import {
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  Loader2,
  Trash2,
  X,
} from "lucide-react";
import { useEffect } from "react";
import type { Dispatch, SetStateAction } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../../../i18n";
import { formatKeyframeTimestampPrecise } from "../../../utils/videoKeyframeExtractor";
import { ContextMenu } from "../../common/ContextMenu";
import { HoverCopyButton } from "../../common/HoverCopyButton";
import type { VideoKeyframeFrame } from "./fileTagUtils";
import { TextSnippetOverlay } from "./TextSnippetOverlay";
import type { TextSnippetOverlayApi } from "./useTextSnippetOverlay";

export type ImagePreviewState = {
  url: string;
  x: number;
  y: number;
};

/** 视频关键帧 chip 的二阶段悬停预览：帧缩略图网格。 */
export type VideoKeyframesPreviewState = {
  title: string;
  frames: VideoKeyframeFrame[];
  x: number;
  y: number;
};

/** 视频关键帧大图查看器：点击 chip 打开，左右切换帧。 */
export type VideoKeyframesViewerState = {
  frames: VideoKeyframeFrame[];
  index: number;
};

export type WebChipMenuState = {
  x: number;
  y: number;
  chip: HTMLElement;
  url: string;
};

export type ChipDetailsState = {
  rows: { label: string; value: string }[];
  content?: string;
  copyText?: string;
  x: number;
  y: number;
};

export type ConversationPreviewState = {
  title: string;
  /** null = 加载中；字符串 = 发送时实际注入的渲染内容 */
  content: string | null;
  /** 加载失败标记 */
  failed?: boolean;
  x: number;
  y: number;
};

type InputOverlayLayerProps = {
  imagePreview: ImagePreviewState | null;
  videoKeyframesPreview: VideoKeyframesPreviewState | null;
  videoKeyframesViewer: VideoKeyframesViewerState | null;
  setVideoKeyframesViewer: Dispatch<
    SetStateAction<VideoKeyframesViewerState | null>
  >;
  imageLightbox: string | null;
  setImageLightbox: Dispatch<SetStateAction<string | null>>;
  textSnippetOverlay: TextSnippetOverlayApi;
  webChipMenu: WebChipMenuState | null;
  setWebChipMenu: Dispatch<SetStateAction<WebChipMenuState | null>>;
  chipDetails: ChipDetailsState | null;
  conversationPreview: ConversationPreviewState | null;
  cancelHideChipDetails: () => void;
  scheduleHideChipDetails: () => void;
  cancelHideConversationPreview: () => void;
  scheduleHideConversationPreview: () => void;
  syncContent: () => void;
  onOpenWebChip: (url: string) => void;
};

export const InputOverlayLayer = ({
  imagePreview,
  videoKeyframesPreview,
  videoKeyframesViewer,
  setVideoKeyframesViewer,
  imageLightbox,
  setImageLightbox,
  textSnippetOverlay,
  webChipMenu,
  setWebChipMenu,
  chipDetails,
  conversationPreview,
  cancelHideChipDetails,
  scheduleHideChipDetails,
  cancelHideConversationPreview,
  scheduleHideConversationPreview,
  syncContent,
  onOpenWebChip,
}: InputOverlayLayerProps): React.JSX.Element => {
  const { t } = useI18n();

  // 大图查看器打开时接管键盘：左右切换帧、Esc 关闭（捕获阶段，避免被全局快捷键吞掉）
  useEffect(() => {
    if (!videoKeyframesViewer) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setVideoKeyframesViewer(null);
        return;
      }
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setVideoKeyframesViewer((prev) => {
        if (!prev || prev.frames.length <= 1) {
          return prev;
        }
        const total = prev.frames.length;
        const step = event.key === "ArrowLeft" ? -1 : 1;
        return { ...prev, index: (prev.index + step + total) % total };
      });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [videoKeyframesViewer, setVideoKeyframesViewer]);

  const viewerFrames = videoKeyframesViewer?.frames ?? [];
  const viewerIndex = videoKeyframesViewer?.index ?? 0;
  const viewerFrame = videoKeyframesViewer
    ? viewerFrames[Math.min(Math.max(viewerIndex, 0), viewerFrames.length - 1)]
    : undefined;
  const stepViewer = (delta: number): void => {
    setVideoKeyframesViewer((prev) => {
      if (!prev || prev.frames.length <= 1) {
        return prev;
      }
      const total = prev.frames.length;
      return { ...prev, index: (prev.index + delta + total) % total };
    });
  };

  return (
    <>
      {imagePreview &&
        createPortal(
          <div
            className="image-chip-preview"
            style={{
              left: imagePreview.x,
              top: imagePreview.y,
              transform: "translate(-50%, calc(-100% - 8px))",
            }}
          >
            <img src={imagePreview.url} alt="preview" />
          </div>,
          document.body,
        )}
      {videoKeyframesPreview &&
        createPortal(
          <div
            className="video-keyframes-preview"
            style={{
              left: videoKeyframesPreview.x,
              top: videoKeyframesPreview.y,
              transform: "translate(-50%, calc(-100% - 8px))",
            }}
          >
            <div className="video-keyframes-preview-title">
              {videoKeyframesPreview.title}
            </div>
            <div
              className="video-keyframes-preview-grid"
              style={{
                gridTemplateColumns: `repeat(${Math.min(
                  videoKeyframesPreview.frames.length,
                  4,
                )}, 108px)`,
              }}
            >
              {videoKeyframesPreview.frames.map((frame, index) => (
                <div className="video-keyframes-preview-frame" key={index}>
                  <img src={frame.dataUrl} alt={frame.timestampLabel} />
                  <span className="video-keyframes-preview-ts">
                    {frame.timestampLabel}
                  </span>
                </div>
              ))}
            </div>
          </div>,
          document.body,
        )}
      {imageLightbox &&
        createPortal(
          <div
            className="image-lightbox-overlay"
            onClick={() => setImageLightbox(null)}
          >
            <img src={imageLightbox} alt="fullscreen" />
          </div>,
          document.body,
        )}
      {videoKeyframesViewer &&
        viewerFrame &&
        createPortal(
          <div
            className="video-keyframes-viewer-overlay"
            onClick={() => setVideoKeyframesViewer(null)}
          >
            {viewerFrames.length > 1 && (
              <button
                type="button"
                className="video-keyframes-viewer-nav is-prev"
                aria-label={t("chatInput.media.keyframesViewerPrev", {
                  defaultValue: "Previous frame",
                })}
                onClick={(event) => {
                  event.stopPropagation();
                  stepViewer(-1);
                }}
              >
                <ChevronLeft size={22} strokeWidth={1.8} />
              </button>
            )}
            <div
              className="video-keyframes-viewer-frame"
              onClick={(event) => event.stopPropagation()}
            >
              <img src={viewerFrame.dataUrl} alt={viewerFrame.timestampLabel} />
              <div className="video-keyframes-viewer-meta">
                <span>
                  {typeof viewerFrame.timestampSeconds === "number"
                    ? formatKeyframeTimestampPrecise(
                        viewerFrame.timestampSeconds,
                      )
                    : viewerFrame.timestampLabel}
                </span>
                {viewerFrames.length > 1 && (
                  <span>
                    {Math.min(viewerIndex, viewerFrames.length - 1) + 1} /{" "}
                    {viewerFrames.length}
                  </span>
                )}
              </div>
            </div>
            {viewerFrames.length > 1 && (
              <button
                type="button"
                className="video-keyframes-viewer-nav is-next"
                aria-label={t("chatInput.media.keyframesViewerNext", {
                  defaultValue: "Next frame",
                })}
                onClick={(event) => {
                  event.stopPropagation();
                  stepViewer(1);
                }}
              >
                <ChevronRight size={22} strokeWidth={1.8} />
              </button>
            )}
            <button
              type="button"
              className="video-keyframes-viewer-close"
              aria-label={t("chatInput.media.keyframesViewerClose", {
                defaultValue: "Close",
              })}
              onClick={(event) => {
                event.stopPropagation();
                setVideoKeyframesViewer(null);
              }}
            >
              <X size={18} strokeWidth={1.8} />
            </button>
          </div>,
          document.body,
        )}
      <TextSnippetOverlay overlay={textSnippetOverlay} />
      {chipDetails &&
        createPortal(
          <div
            className="chip-details-preview"
            style={{
              left: chipDetails.x,
              top: chipDetails.y,
              transform: "translate(-50%, calc(-100% - 8px))",
            }}
            onMouseEnter={cancelHideChipDetails}
            onMouseLeave={scheduleHideChipDetails}
          >
            {chipDetails.rows.length > 0 ? (
              <div className="chip-details-preview-rows">
                {chipDetails.rows.map((row) => (
                  <div className="chip-details-preview-row" key={row.label}>
                    <span className="chip-details-preview-label">
                      {row.label}
                    </span>
                    <span className="chip-details-preview-value">
                      {row.value}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
            {chipDetails.content ? (
              <div className="chip-details-preview-content-wrap">
                <pre
                  className={`chip-details-preview-content${
                    chipDetails.copyText ? " has-copy" : ""
                  }`}
                >
                  {chipDetails.content}
                </pre>
                {chipDetails.copyText ? (
                  <div className="chip-details-preview-copy">
                    <HoverCopyButton text={chipDetails.copyText} />
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>,
          document.body,
        )}
      {conversationPreview &&
        createPortal(
          <div
            className="conversation-chip-preview"
            style={{
              left: conversationPreview.x,
              top: conversationPreview.y,
              transform: "translate(-50%, calc(-100% - 8px))",
            }}
            onMouseEnter={cancelHideConversationPreview}
            onMouseLeave={scheduleHideConversationPreview}
          >
            <div className="conversation-chip-preview-header">
              <span className="conversation-chip-preview-title">
                <span className="conversation-chip-preview-name">
                  {conversationPreview.title ||
                    t("chatInput.conversationPreviewUntitled", {
                      defaultValue: "未命名会话",
                    })}
                </span>
              </span>
              <span className="conversation-chip-preview-badge">
                {t("chatInput.conversationPreviewBadge", {
                  defaultValue: "引用上下文",
                })}
              </span>
            </div>
            {conversationPreview.content === null ? (
              <div className="conversation-chip-preview-status">
                <Loader2
                  size={13}
                  className="conversation-chip-preview-spinner"
                  aria-hidden="true"
                />
                {t("chatInput.conversationPreviewLoading", {
                  defaultValue: "正在加载会话内容…",
                })}
              </div>
            ) : conversationPreview.failed ? (
              <div className="conversation-chip-preview-status error">
                {t("chatInput.conversationPreviewFailed", {
                  defaultValue: "会话内容加载失败",
                })}
              </div>
            ) : conversationPreview.content.trim() ? (
              <pre className="conversation-chip-preview-content">
                {conversationPreview.content}
              </pre>
            ) : (
              <div className="conversation-chip-preview-status">
                {t("chatInput.conversationPreviewEmpty", {
                  defaultValue: "该会话暂无可注入的内容",
                })}
              </div>
            )}
            <div className="conversation-chip-preview-footer">
              {t("chatInput.conversationPreviewHint", {
                defaultValue:
                  "发送时实际注入的上下文（已清洗思考与工具细节，并按预算裁剪）",
              })}
            </div>
          </div>,
          document.body,
        )}
      {webChipMenu && (
        <ContextMenu
          x={webChipMenu.x}
          y={webChipMenu.y}
          items={[
            {
              id: "web-chip-open",
              label: t("chatInput.webChipOpen", {
                defaultValue: "打开页面",
              }),
              icon: <ExternalLink size={13} strokeWidth={1.8} />,
              onClick: () => {
                onOpenWebChip(webChipMenu.url);
                setWebChipMenu(null);
              },
            },
            {
              id: "web-chip-copy-link",
              label: t("chatInput.webChipCopyLink", {
                defaultValue: "复制链接",
              }),
              icon: <Copy size={13} strokeWidth={1.8} />,
              onClick: () => {
                void window.snow
                  .writeClipboardText(webChipMenu.url)
                  .catch(() => {});
                setWebChipMenu(null);
              },
            },
            {
              id: "web-chip-remove",
              label: t("chatInput.webChipRemove", {
                defaultValue: "移除引用",
              }),
              icon: <Trash2 size={13} strokeWidth={1.8} />,
              onClick: () => {
                webChipMenu.chip.remove();
                setWebChipMenu(null);
                syncContent();
              },
            },
          ]}
          onClose={() => setWebChipMenu(null)}
        />
      )}
    </>
  );
};
