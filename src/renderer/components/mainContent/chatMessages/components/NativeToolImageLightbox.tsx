import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ImagePlus,
  Loader2,
  MessageSquarePlus,
  Pencil,
  Sparkles,
  X,
} from "lucide-react";
import { useI18n } from "../../../../i18n";
import { dispatchDrawingReference } from "../../../../utils/drawingReferenceBus";
import { useImageEditCapability } from "../../../../utils/imageEditCapability";
import { copyImageToClipboard } from "../../../../utils/imageClipboard";
import { downloadImageSrc } from "../../../../utils/imageDownload";
import { rightPanelEvents } from "../../../rightPanel/rightPanelEvents";
import {
  columnsForCount,
  IMG_TALL_RATIO,
  IMG_WIDE_RATIO,
} from "../toolCalls/imagegenUtils";

export type NativeToolGalleryImage = {
  src: string;
  alt: string;
  path?: string;
  mimeType?: string;
  prompt?: string;
};

type NativeToolImageGalleryProps = {
  images: readonly NativeToolGalleryImage[];
  status?: string;
  compact?: boolean;
  streamingBadge?: string;
};

export const NativeToolImageGallery = ({
  images,
  status = "completed",
  compact = false,
  streamingBadge,
}: NativeToolImageGalleryProps): React.JSX.Element | null => {
  const { t } = useI18n();
  const capability = useImageEditCapability();
  const [lightboxIndex, setLightboxIndex] = useState(-1);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [sentIndex, setSentIndex] = useState<number | null>(null);
  const [refIndex, setRefIndex] = useState<number | null>(null);
  const [copyingLightbox, setCopyingLightbox] = useState(false);
  const [copiedLightbox, setCopiedLightbox] = useState(false);
  const [sentLightbox, setSentLightbox] = useState(false);
  const [refLightbox, setRefLightbox] = useState(false);
  const [ratios, setRatios] = useState<Record<number, number>>({});
  const copyTimerRef = useRef<number | null>(null);
  const sentTimerRef = useRef<number | null>(null);
  const refTimerRef = useRef<number | null>(null);
  const lightboxCopyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      if (sentTimerRef.current !== null) {
        window.clearTimeout(sentTimerRef.current);
      }
      if (refTimerRef.current !== null) {
        window.clearTimeout(refTimerRef.current);
      }
      if (lightboxCopyTimerRef.current !== null) {
        window.clearTimeout(lightboxCopyTimerRef.current);
      }
    };
  }, []);

  const activeImage =
    lightboxIndex >= 0 && lightboxIndex < images.length
      ? images[lightboxIndex]
      : null;

  const closeLightbox = useCallback(() => {
    setLightboxIndex(-1);
  }, []);

  const stepLightbox = useCallback(
    (delta: number) => {
      setLightboxIndex((prev) => {
        if (prev < 0) return -1;
        const next = prev + delta;
        if (next < 0 || next >= images.length) return prev;
        return next;
      });
    },
    [images.length],
  );

  useEffect(() => {
    if (!activeImage) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeLightbox();
      } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
        event.preventDefault();
        stepLightbox(-1);
      } else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
        event.preventDefault();
        stepLightbox(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeImage, closeLightbox, stepLightbox]);

  if (images.length === 0) {
    return null;
  }

  const handleCopyImage = async (
    src: string,
    inLightbox: boolean,
    index = 0,
  ) => {
    if (inLightbox) {
      setCopyingLightbox(true);
    }
    try {
      const ok = await copyImageToClipboard({ src });
      if (!ok) return;
      if (inLightbox) {
        setCopiedLightbox(true);
        if (lightboxCopyTimerRef.current !== null) {
          window.clearTimeout(lightboxCopyTimerRef.current);
        }
        lightboxCopyTimerRef.current = window.setTimeout(
          () => setCopiedLightbox(false),
          1500,
        );
      } else {
        setCopiedIndex(index);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(
          () => setCopiedIndex(null),
          1500,
        );
      }
    } catch {
      // Clipboard may be unavailable in non-DOM/restricted contexts
    } finally {
      if (inLightbox) {
        setCopyingLightbox(false);
      }
    }
  };

  const handleDownload = (src: string) => {
    downloadImageSrc(src).catch(() => {});
  };

  const handleOpenInRightPanel = useCallback(
    (image: NativeToolGalleryImage, index: number) => {
      const imageKey =
        image.path || `${image.alt || "image"}-${index}-${image.src.slice(0, 48)}`;
      rightPanelEvents.emit("open-image-viewer", {
        imageKey,
        src: image.src,
        title:
          image.alt ||
          t("rightPanel.imageViewer.title", { defaultValue: "图像" }),
        path: image.path,
        alt: image.alt,
        mimeType: image.mimeType,
        prompt: image.prompt,
      });
    },
    [t],
  );

  const handleSendToChat = async (
    image: NativeToolGalleryImage,
    inLightbox: boolean,
    index = 0,
  ) => {
    try {
      let dataUrl: string | null = null;
      if (image.path && window.snow?.resolveLibraryImage) {
        dataUrl = await window.snow.resolveLibraryImage(image.path);
      } else if (image.src.startsWith("data:")) {
        dataUrl = image.src;
      } else if (window.snow?.readImageSource) {
        dataUrl = await window.snow.readImageSource(image.src);
      }
      if (!dataUrl) {
        return;
      }
      window.dispatchEvent(
        new CustomEvent("chat-input:insert-images", {
          detail: {
            images: [
              {
                name: image.alt || "image.png",
                dataUrl,
              },
            ],
          },
        }),
      );
      if (inLightbox) {
        setSentLightbox(true);
        if (sentTimerRef.current !== null) {
          window.clearTimeout(sentTimerRef.current);
        }
        sentTimerRef.current = window.setTimeout(
          () => setSentLightbox(false),
          1500,
        );
      } else {
        setSentIndex(index);
        if (sentTimerRef.current !== null) {
          window.clearTimeout(sentTimerRef.current);
        }
        sentTimerRef.current = window.setTimeout(
          () => setSentIndex(null),
          1500,
        );
      }
    } catch {
      // Ignore unavailable IPC in non-Electron test environments
    }
  };

  const handleUseAsReference = (
    image: NativeToolGalleryImage,
    inLightbox: boolean,
    index = 0,
  ) => {
    if (!image.path) {
      return;
    }
    dispatchDrawingReference({
      path: image.path,
      mimeType: image.mimeType || "image/png",
      openPanel: true,
    });
    if (inLightbox) {
      setRefLightbox(true);
      if (refTimerRef.current !== null) {
        window.clearTimeout(refTimerRef.current);
      }
      refTimerRef.current = window.setTimeout(
        () => setRefLightbox(false),
        1500,
      );
    } else {
      setRefIndex(index);
      if (refTimerRef.current !== null) {
        window.clearTimeout(refTimerRef.current);
      }
      refTimerRef.current = window.setTimeout(() => setRefIndex(null), 1500);
    }
  };

  const gridStyle =
    images.length > 1
      ? ({
          gridTemplateColumns: `repeat(${columnsForCount(images.length)}, minmax(0, 1fr))`,
        } as React.CSSProperties)
      : undefined;

  const lightboxElement =
    activeImage && typeof document !== "undefined" && document.body
      ? createPortal(
          <div
            className="tool-call-imagegen-lightbox"
            onClick={closeLightbox}
            role="presentation"
          >
            <button
              type="button"
              className="image-library-lightbox-nav prev"
              onClick={(event) => {
                event.stopPropagation();
                stepLightbox(-1);
              }}
              aria-label={t("toolCall.imagegen.prev", { defaultValue: "Previous" })}
              title={t("toolCall.imagegen.prev", { defaultValue: "Previous" })}
              disabled={lightboxIndex <= 0}
            >
              <ChevronLeft size={22} aria-hidden="true" />
            </button>
            <img
              key={lightboxIndex}
              src={activeImage.src}
              alt={activeImage.alt}
              draggable={false}
              onClick={(event) => event.stopPropagation()}
            />
            <button
              type="button"
              className="image-library-lightbox-nav next"
              onClick={(event) => {
                event.stopPropagation();
                stepLightbox(1);
              }}
              aria-label={t("toolCall.imagegen.next", { defaultValue: "Next" })}
              title={t("toolCall.imagegen.next", { defaultValue: "Next" })}
              disabled={lightboxIndex < 0 || lightboxIndex >= images.length - 1}
            >
              <ChevronRight size={22} aria-hidden="true" />
            </button>
            <div
              className="tool-call-imagegen-lightbox-toolbar"
              onClick={(event) => event.stopPropagation()}
            >
              <span className="image-library-lightbox-meta">
                {`${lightboxIndex + 1} / ${images.length}`}
              </span>
              <button
                type="button"
                className="tool-call-imagegen-download"
                onClick={() => {
                  handleOpenInRightPanel(activeImage, lightboxIndex);
                  closeLightbox();
                }}
                title={
                  capability.canAiEdit
                    ? t("rightPanel.imageViewer.editAction", {
                        defaultValue: "编辑",
                      })
                    : t("rightPanel.imageViewer.previewAction", {
                        defaultValue: "在面板中查看",
                      })
                }
              >
                <Pencil size={13} aria-hidden="true" />
                {capability.canAiEdit
                  ? t("rightPanel.imageViewer.editAction", {
                      defaultValue: "编辑",
                    })
                  : t("rightPanel.imageViewer.previewAction", {
                      defaultValue: "在面板中查看",
                    })}
              </button>
              {activeImage.path ? (
                <button
                  type="button"
                  className="tool-call-imagegen-download"
                  onClick={() =>
                    handleUseAsReference(activeImage, true, lightboxIndex)
                  }
                  title={t("nativeTools.imageGen.useAsReference", {
                    defaultValue: "Use as ref",
                  })}
                >
                  {refLightbox ? (
                    <Check size={13} aria-hidden="true" />
                  ) : (
                    <ImagePlus size={13} aria-hidden="true" />
                  )}
                  {refLightbox
                    ? t("nativeTools.imageGen.refSet", {
                        defaultValue: "Ref set",
                      })
                    : t("nativeTools.imageGen.useAsReference", {
                        defaultValue: "Use as ref",
                      })}
                </button>
              ) : null}
              <button
                type="button"
                className="tool-call-imagegen-download"
                onClick={() =>
                  void handleSendToChat(activeImage, true, lightboxIndex)
                }
                title={t("nativeTools.imageGen.sendToChat", {
                  defaultValue: "Send to chat",
                })}
              >
                {sentLightbox ? (
                  <Check size={13} aria-hidden="true" />
                ) : (
                  <MessageSquarePlus size={13} aria-hidden="true" />
                )}
                {sentLightbox
                  ? t("nativeTools.imageGen.sentToChat", {
                      defaultValue: "Added",
                    })
                  : t("nativeTools.imageGen.sendToChat", {
                      defaultValue: "Send to chat",
                    })}
              </button>
              <button
                type="button"
                className="tool-call-imagegen-download"
                onClick={() => handleDownload(activeImage.src)}
                title={t("toolCall.imagegen.download", { defaultValue: "Save" })}
                aria-label={t("toolCall.imagegen.download", { defaultValue: "Save" })}
              >
                <Download size={13} aria-hidden="true" />
                {t("toolCall.imagegen.download", { defaultValue: "Save" })}
              </button>
              <button
                type="button"
                className="tool-call-imagegen-download"
                disabled={copyingLightbox}
                onClick={() => void handleCopyImage(activeImage.src, true)}
              >
                {copyingLightbox ? (
                  <Loader2
                    className="tool-call-icon-spinning"
                    size={13}
                    aria-hidden="true"
                  />
                ) : copiedLightbox ? (
                  <Check size={13} aria-hidden="true" />
                ) : (
                  <Copy size={13} aria-hidden="true" />
                )}
                {copiedLightbox
                  ? t("toolCall.imagegen.imageCopied", { defaultValue: "Copied" })
                  : t("toolCall.imagegen.copyImage", { defaultValue: "Copy" })}
              </button>
              <button
                type="button"
                className="tool-call-imagegen-lightbox-close"
                onClick={closeLightbox}
                aria-label={t("toolCall.imagegen.close", { defaultValue: "Close" })}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          </div>,
          document.body,
        )
      : null;

  const isSingle = images.length === 1;
  const isStandaloneSingle = !compact && isSingle;
  const isStandaloneMulti = !compact && !isSingle;

  const gridClassName = [
    "tool-call-imagegen-grid",
    isSingle ? "tool-call-imagegen-grid-single" : "is-multi",
    isStandaloneSingle ? "native-imagegen-grid-single" : "",
    isStandaloneMulti ? "native-imagegen-grid-multi" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={`tool-call-imagegen tool-call-imagegen-result native-tool-imagegen${compact ? " native-tool-imagegen--compact" : ""}`}
      data-native-tool-kind="image_generation"
      data-native-tool-status={status}
    >
      {isStandaloneMulti ? (
        <div className="native-imagegen-multi-header">
          <Sparkles size={12} aria-hidden="true" />
          <span>
            {t("nativeTools.kind.imageGeneration", {
              defaultValue: "Image Generation",
            })}
          </span>
          <span className="native-imagegen-multi-sep" aria-hidden="true">
            ·
          </span>
          <span className="native-imagegen-multi-count">
            {t("toolCall.imagegen.count", {
              defaultValue: `${images.length} image(s)`,
              values: { count: images.length },
            })}
          </span>
        </div>
      ) : null}

      <div className={gridClassName} style={gridStyle}>
        {images.map((image, idx) => {
          const ratio = ratios[idx];
          const figureClassName = [
            "tool-call-imagegen-figure",
            isStandaloneSingle ? "native-imagegen-card" : "",
            isSingle && ratio !== undefined && ratio > IMG_WIDE_RATIO
              ? "tool-call-imagegen-figure-wide"
              : "",
            isSingle && ratio !== undefined && ratio < IMG_TALL_RATIO
              ? "tool-call-imagegen-figure-tall"
              : "",
          ]
            .filter(Boolean)
            .join(" ");
          const style =
            ratio && isSingle
              ? ({ "--img-ar": ratio } as React.CSSProperties)
              : undefined;
          const isCopied = copiedIndex === idx;
          const isSent = sentIndex === idx;
          const isRefSet = refIndex === idx;
          const copyLabel = isCopied
            ? t("toolCall.imagegen.imageCopied", { defaultValue: "Copied" })
            : t("toolCall.imagegen.copyImage", { defaultValue: "Copy" });
          const editLabel = capability.canAiEdit
            ? t("rightPanel.imageViewer.editAction", { defaultValue: "编辑" })
            : t("rightPanel.imageViewer.previewAction", {
                defaultValue: "在面板中查看",
              });
          const saveLabel = t("toolCall.imagegen.download", {
            defaultValue: "Save",
          });
          const sendToChatLabel = isSent
            ? t("nativeTools.imageGen.sentToChat", { defaultValue: "Added" })
            : t("nativeTools.imageGen.sendToChat", {
                defaultValue: "Send to chat",
              });
          const useAsRefLabel = isRefSet
            ? t("nativeTools.imageGen.refSet", { defaultValue: "Ref set" })
            : t("nativeTools.imageGen.useAsReference", {
                defaultValue: "Use as ref",
              });

          return (
            <figure
              key={`${image.alt}-${idx}`}
              className={figureClassName}
              style={style}
            >
              <div className="native-imagegen-frame">
                <button
                  type="button"
                  className="tool-call-imagegen-thumb native-imagegen-thumb"
                  onClick={() => setLightboxIndex(idx)}
                  title={t("toolCall.imagegen.zoom", { defaultValue: "Zoom" })}
                  aria-label={t("toolCall.imagegen.zoom", {
                    defaultValue: "Zoom",
                  })}
                >
                  <img
                    src={image.src}
                    alt={image.alt}
                    loading="lazy"
                    onLoad={(event) => {
                      const el = event.currentTarget;
                      if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                        const nextRatio = el.naturalWidth / el.naturalHeight;
                        setRatios((prev) =>
                          prev[idx] === nextRatio
                            ? prev
                            : { ...prev, [idx]: nextRatio },
                        );
                      }
                    }}
                  />
                  {images.length > 1 ? (
                    <span className="tool-call-imagegen-badge">{idx + 1}</span>
                  ) : null}
                </button>
                {streamingBadge && idx === 0 ? (
                  <span className="native-imagegen-live-pill">
                    <Loader2
                      className="tool-call-icon-spinning"
                      size={11}
                      aria-hidden="true"
                    />
                    <span>{streamingBadge}</span>
                  </span>
                ) : null}
                {!isStandaloneSingle ? (
                  <div className="native-imagegen-tile-actions">
                    <button
                      type="button"
                      className="native-imagegen-tile-btn"
                      onClick={(event) => {
                        event.stopPropagation();
                        handleOpenInRightPanel(image, idx);
                      }}
                      title={editLabel}
                      aria-label={editLabel}
                    >
                      <Pencil size={12} aria-hidden="true" />
                    </button>
                    {image.path ? (
                      <button
                        type="button"
                        className="native-imagegen-tile-btn"
                        onClick={(event) => {
                          event.stopPropagation();
                          handleUseAsReference(image, false, idx);
                        }}
                        title={useAsRefLabel}
                        aria-label={useAsRefLabel}
                      >
                        {isRefSet ? (
                          <Check size={12} aria-hidden="true" />
                        ) : (
                          <ImagePlus size={12} aria-hidden="true" />
                        )}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="native-imagegen-tile-btn"
                      onClick={(event) => {
                        event.stopPropagation();
                        void handleSendToChat(image, false, idx);
                      }}
                      title={sendToChatLabel}
                      aria-label={sendToChatLabel}
                    >
                      {isSent ? (
                        <Check size={12} aria-hidden="true" />
                      ) : (
                        <MessageSquarePlus size={12} aria-hidden="true" />
                      )}
                    </button>
                    <button
                      type="button"
                      className="native-imagegen-tile-btn"
                      onClick={(event) => {
                        event.stopPropagation();
                        void handleCopyImage(image.src, false, idx);
                      }}
                      title={copyLabel}
                      aria-label={copyLabel}
                    >
                      {isCopied ? (
                        <Check size={12} aria-hidden="true" />
                      ) : (
                        <Copy size={12} aria-hidden="true" />
                      )}
                    </button>
                    <button
                      type="button"
                      className="native-imagegen-tile-btn"
                      onClick={(event) => {
                        event.stopPropagation();
                        handleDownload(image.src);
                      }}
                      title={saveLabel}
                      aria-label={saveLabel}
                    >
                      <Download size={12} aria-hidden="true" />
                    </button>
                  </div>
                ) : null}
              </div>
              {isStandaloneSingle ? (
                <div className="native-imagegen-footer">
                  <span
                    className="native-imagegen-caption"
                    title={image.prompt || undefined}
                  >
                    <Sparkles size={11} aria-hidden="true" />
                    <span>
                      {t("nativeTools.kind.imageGeneration", {
                        defaultValue: "Image Generation",
                      })}
                    </span>
                  </span>
                  <span className="native-imagegen-actions">
                    <button
                      type="button"
                      className="native-imagegen-action-btn"
                      onClick={() => handleOpenInRightPanel(image, idx)}
                      title={
                        capability.canAiEdit
                          ? editLabel
                          : t(
                              capability.reasonKey ??
                                "rightPanel.imageViewer.noEditCapabilityHint",
                              {
                                defaultValue:
                                  "当前模型不支持图像编辑，将以只读预览打开",
                              },
                            )
                      }
                    >
                      <Pencil size={12} aria-hidden="true" />
                      <span>{editLabel}</span>
                    </button>
                    {image.path ? (
                      <button
                        type="button"
                        className="native-imagegen-action-btn"
                        onClick={() => handleUseAsReference(image, false, idx)}
                        title={useAsRefLabel}
                      >
                        {isRefSet ? (
                          <Check size={12} aria-hidden="true" />
                        ) : (
                          <ImagePlus size={12} aria-hidden="true" />
                        )}
                        <span>{useAsRefLabel}</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="native-imagegen-action-btn"
                      onClick={() => void handleSendToChat(image, false, idx)}
                      title={sendToChatLabel}
                    >
                      {isSent ? (
                        <Check size={12} aria-hidden="true" />
                      ) : (
                        <MessageSquarePlus size={12} aria-hidden="true" />
                      )}
                      <span>{sendToChatLabel}</span>
                    </button>
                    <button
                      type="button"
                      className="native-imagegen-action-btn"
                      onClick={() => void handleCopyImage(image.src, false, idx)}
                      title={copyLabel}
                    >
                      {isCopied ? (
                        <Check size={12} aria-hidden="true" />
                      ) : (
                        <Copy size={12} aria-hidden="true" />
                      )}
                      <span>{copyLabel}</span>
                    </button>
                    <button
                      type="button"
                      className="native-imagegen-action-btn"
                      onClick={() => handleDownload(image.src)}
                      title={saveLabel}
                    >
                      <Download size={12} aria-hidden="true" />
                      <span>{saveLabel}</span>
                    </button>
                  </span>
                </div>
              ) : null}
            </figure>
          );
        })}
      </div>
      {lightboxElement}
    </div>
  );
};
