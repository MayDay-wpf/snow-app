import { memo, type ReactNode } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Pencil,
  Sparkles,
  X,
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

/** 灯箱项：画廊项的超集（`record` 已由共享类型保证形状一致）。 */
export type LightboxGalleryItem = DrawingGalleryItem;

/**
 * 可保存项的**最小结构契约**：单张保存只读取 `src`、`image.path` 与
 * `record.relativePath`，因此用结构化最小类型而非完整画廊项，让画廊项与
 * 灯箱项都能直接传入。
 */
export type SavableImageItem = {
  src: string;
  key?: string;
  path?: string;
  image?: { path?: string };
  record?: { relativePath?: string; mimeType?: string; prompt?: string };
};

export type DrawingLightboxProps = {
  lightbox: {
    items: LightboxGalleryItem[];
    index: number;
  } | null;
  closeLightbox: () => void;
  lightboxStep: (step: number) => void;
  saving: boolean;
  handleSaveOne: (item: SavableImageItem) => Promise<void>;
  canUseAsReference: boolean;
  handleUseAsReference: (record: DrawingLibraryRecord) => void;
  formatTime: (iso: string) => string;
  renderLibraryImage: (props: {
    path?: string;
    src?: string;
    alt: string;
  }) => ReactNode;
};

export const DrawingLightbox = memo(function DrawingLightbox({
  lightbox,
  closeLightbox,
  lightboxStep,
  saving,
  handleSaveOne,
  canUseAsReference,
  handleUseAsReference,
  formatTime,
  renderLibraryImage,
}: DrawingLightboxProps): React.JSX.Element | null {
  const { t } = useI18n();
  const capability = useImageEditCapability();

  if (!lightbox) return null;
  const lightboxItem = lightbox.items[lightbox.index];
  if (!lightboxItem) return null;

  const rec = lightboxItem.record;
  const aspectRatio = formatImageAspectRatio(rec?.width, rec?.height);
  const sizeText =
    rec?.width && rec?.height ? `${rec.width}×${rec.height}` : null;

  return (
    <div
      className="ai-drawing-lightbox ai-drawing-spotlight"
      role="dialog"
      aria-modal="true"
      onClick={closeLightbox}
    >
      <div className="ai-drawing-spotlight-glow" aria-hidden="true">
        {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
          <span
            key={i}
            className={`ai-drawing-particle ai-drawing-particle--${i}`}
          />
        ))}
      </div>
      <div
        className="ai-drawing-spotlight-topbar"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="ai-drawing-spotlight-badges">
          {lightbox.items.length > 1 && (
            <span className="ai-drawing-lightbox-counter">
              {t("rightPanel.aiDrawing.lightboxCounter", {
                values: {
                  index: lightbox.index + 1,
                  total: lightbox.items.length,
                },
              })}
            </span>
          )}
          {rec?.model ? (
            <span className="tool-call-imagegen-model-chip" title={rec.model}>
              <ModelBrandIcon model={rec.model} size={13} />
              <span className="tool-call-imagegen-model-name">{rec.model}</span>
            </span>
          ) : null}
          {sizeText ? (
            <span className="tool-call-imagegen-param-chip">{sizeText}</span>
          ) : null}
          {aspectRatio ? (
            <span className="tool-call-imagegen-param-chip">
              {aspectRatio}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          className="ai-drawing-lightbox-close"
          title={t("toolCall.imagegen.close", { defaultValue: "Close" })}
          onClick={closeLightbox}
        >
          <X size={18} strokeWidth={1.8} />
        </button>
      </div>
      {lightbox.items.length > 1 && (
        <>
          <button
            type="button"
            className="ai-drawing-lightbox-nav ai-drawing-lightbox-prev"
            title={t("toolCall.imagegen.prev", { defaultValue: "Previous" })}
            onClick={(event) => {
              event.stopPropagation();
              lightboxStep(-1);
            }}
          >
            <ChevronLeft size={22} strokeWidth={1.8} />
          </button>
          <button
            type="button"
            className="ai-drawing-lightbox-nav ai-drawing-lightbox-next"
            title={t("toolCall.imagegen.next", { defaultValue: "Next" })}
            onClick={(event) => {
              event.stopPropagation();
              lightboxStep(1);
            }}
          >
            <ChevronRight size={22} strokeWidth={1.8} />
          </button>
        </>
      )}
      <div
        className="ai-drawing-lightbox-body"
        onClick={(event) => event.stopPropagation()}
      >
        <div
          key={`${lightbox.index}-${lightboxItem.key ?? ""}`}
          className="ai-drawing-spotlight-stage"
          onMouseMove={(event) => {
            const el = event.currentTarget;
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return;
            const px = (event.clientX - rect.left) / rect.width;
            const py = (event.clientY - rect.top) / rect.height;
            el.style.setProperty("--rx", `${((0.5 - py) * 6).toFixed(2)}deg`);
            el.style.setProperty("--ry", `${((px - 0.5) * 6).toFixed(2)}deg`);
          }}
          onMouseLeave={(event) => {
            event.currentTarget.style.setProperty("--rx", "0deg");
            event.currentTarget.style.setProperty("--ry", "0deg");
          }}
        >
          {renderLibraryImage({
            path:
              lightboxItem.path ??
              lightboxItem.record?.relativePath ??
              lightboxItem.image?.path,
            src:
              (lightboxItem.path ??
              lightboxItem.record?.relativePath ??
              lightboxItem.image?.path)
                ? undefined
                : lightboxItem.src,
            alt: t("toolCall.imagegen.generatedImage", {
              defaultValue: "Generated image",
            }),
          })}
        </div>
        {lightboxItem.record?.prompt && (
          <div className="ai-drawing-lightbox-meta">
            <span className="ai-drawing-lightbox-prompt">
              {lightboxItem.record.prompt}
            </span>
            <span className="ai-drawing-lightbox-time">
              {formatTime(lightboxItem.record.createdAt)}
            </span>
          </div>
        )}
        <div className="ai-drawing-lightbox-actions">
          <button
            type="button"
            className="ai-drawing-lightbox-btn"
            onClick={() => {
              const targetPath =
                lightboxItem.path ??
                lightboxItem.record?.relativePath ??
                lightboxItem.image?.path;
              rightPanelEvents.emit("open-image-viewer", {
                imageKey:
                  targetPath ||
                  lightboxItem.key ||
                  `spotlight-${lightbox.index}`,
                src: lightboxItem.src,
                title: t("rightPanel.imageViewer.title", {
                  defaultValue: "图像",
                }),
                path: targetPath,
                mimeType:
                  lightboxItem.record?.mimeType ??
                  lightboxItem.image?.mimeType,
                prompt: lightboxItem.record?.prompt,
              });
              closeLightbox();
            }}
          >
            <Pencil size={14} strokeWidth={1.8} />
            <span>
              {capability.canAiEdit
                ? t("rightPanel.imageViewer.editAction", {
                    defaultValue: "编辑",
                  })
                : t("rightPanel.imageViewer.previewAction", {
                    defaultValue: "在面板中查看",
                  })}
            </span>
          </button>
          {canUseAsReference && lightboxItem.record && (
            <button
              type="button"
              className="ai-drawing-lightbox-btn"
              onClick={() => {
                if (lightboxItem.record) {
                  handleUseAsReference(lightboxItem.record);
                }
                closeLightbox();
              }}
            >
              <Sparkles size={14} strokeWidth={1.8} />
              <span>
                {t("toolCall.imagegen.refEdit", {
                  defaultValue: "Use as reference",
                })}
              </span>
            </button>
          )}
          <button
            type="button"
            className="ai-drawing-lightbox-btn"
            disabled={saving}
            onClick={() => void handleSaveOne(lightboxItem)}
          >
            <Download size={14} strokeWidth={1.8} />
            <span>
              {t("toolCall.imagegen.download", {
                defaultValue: "Save image",
              })}
            </span>
          </button>
        </div>

        {lightbox.items.length > 1 && (
          <div className="ai-drawing-spotlight-strip">
            {lightbox.items.map((item, idx) => {
              const isCurrent = idx === lightbox.index;
              const thumbPath =
                item.path ?? item.record?.relativePath ?? item.image?.path;
              return (
                <button
                  key={item.key ?? idx}
                  type="button"
                  className={`ai-drawing-spotlight-thumb${isCurrent ? " is-active" : ""}`}
                  onClick={() => lightboxStep(idx - lightbox.index)}
                  aria-label={`${idx + 1}`}
                >
                  {renderLibraryImage({
                    path: thumbPath,
                    src: thumbPath ? undefined : item.src,
                    alt: `${idx + 1}`,
                  })}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
});
