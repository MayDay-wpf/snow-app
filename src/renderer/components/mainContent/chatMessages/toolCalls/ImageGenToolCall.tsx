import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ComfyProgressCaption } from "./ComfyProgressCaption";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  Image as ImageIcon,
  Link2,
  Loader2,
  Pencil,
  Sparkles,
  X,
} from "lucide-react";
import { useI18n } from "../../../../i18n";
import { downloadImageSrc } from "../../../../utils/imageDownload";
import { imageProxyUrl } from "../../../../utils/imageProxyUrl";
import { useImageEditCapability } from "../../../../utils/imageEditCapability";
import { ModelBrandIcon } from "../../../common/ModelBrandIcon";
import { rightPanelEvents } from "../../../rightPanel/rightPanelEvents";
import type { ToolCallInfo } from "../utils/conversationTypes";
import { getErrorMessage } from "../utils/conversationHelpers";
import { ToolCallNode } from "./shared/ToolCallNode";
import {
  comfyProgressText,
  type ComfyProgress,
} from "../../../../utils/comfyProgress";
import {
  imageGenerationStatusKey,
  liveComfyProgress,
} from "../utils/imageGenerationState";
import { ImageGenPromptParams } from "./ImageGenPromptParams";
import { ImageGenToolbar } from "./ImageGenToolbar";
import {
  imageGenRetryHistory,
  imageGenRunOptions,
  runImageGenCall,
  type ImageGenOutput,
  type ImageGenVersionMode,
} from "./imagegenRun";
import { ImageGenHistoryPanel } from "./ImageGenHistoryPanel";
import { useImageGenActions } from "./useImageGenActions";
import {
  classifyImageGenError,
  columnsForCount,
  formatParamValue,
  gallerySlotParams,
  generatedImageSrc,
  imageGenErrorTitleKey,
  IMG_TALL_RATIO,
  IMG_WIDE_RATIO,
  parseImageGenArgs,
  parseImageGenResult,
  randomVariantSeed,
  referenceImageSrc,
  truncateLabel,
  withReferenceImage,
  withVariantSeed,
  type GalleryItem,
  type LightboxTarget,
} from "./imagegenUtils";

type ImageGenToolCallProps = {
  toolCall: ToolCallInfo;
};

/** 失败重试状态：组件内自持，不写回会话（避免与 agent loop 状态机竞争）。 */
type RetryState =
  | { status: "idle" }
  | {
      status: "running";
      streamingImages: NonNullable<ToolCallInfo["streamingImages"]>;
      progress?: ComfyProgress;
    }
  | {
      status: "failed";
      error: string;
      argsJson: string;
      history: ReturnType<typeof imageGenRetryHistory>;
    };

export const ImageGenToolCall = ({ toolCall }: ImageGenToolCallProps) => (
  <ImageGenCard
    key={JSON.stringify([
      toolCall.interactionId,
      toolCall.callId,
      toolCall.imageGenerationTaskId,
    ])}
    toolCall={toolCall}
  />
);

const ImageGenCard = ({
  toolCall,
}: ImageGenToolCallProps): React.JSX.Element => {
  const { t } = useI18n();
  const retrying = useRef(false);
  const capability = useImageEditCapability();
  const [lightbox, setLightbox] = useState<LightboxTarget | null>(null);
  /** 灯箱当前图片在 galleryItems 中的索引（-1 = 未打开），同批次切换用 */
  const [lightboxIndex, setLightboxIndex] = useState(-1);

  // ------------------------------------------------------------------
  // 通用重跑通道：重试 / 变体 / 以图为参考重生成共用。
  // 复用 mcp:call-tool 以指定参数执行，流式 partial_image 实时预览，
  // 结果覆盖展示（组件内 state，不写回会话）。
  // ------------------------------------------------------------------
  /** 以某张结果图为参考重生成（轻量图生图工作台） */
  const [refEdit, setRefEdit] = useState<{
    item: GalleryItem;
    prompt: string;
    error?: string;
  } | null>(null);

  const [retry, setRetry] = useState<RetryState>({ status: "idle" });
  const [output, setOutput] = useState<ImageGenOutput>();
  const currentArgs = output?.argsJson ?? toolCall.arguments;
  const failedHistory = retry.status === "failed" ? retry.history : undefined;
  const currentResult = useMemo(() => {
    const source = output?.parsed ?? parseImageGenResult(toolCall.result);
    return failedHistory ? { ...source, history: failedHistory } : source;
  }, [output, toolCall.result, failedHistory]);
  const options = useMemo(
    () => imageGenRunOptions(currentArgs, currentResult),
    [currentArgs, currentResult],
  );
  const handleGenerate = useCallback(
    async (
      argsJson: string,
      version: ImageGenVersionMode = "checked",
    ): Promise<void> => {
      if (!options.canRun || retry.status === "running" || retrying.current)
        return;
      retrying.current = true;
      setRetry({ status: "running", streamingImages: [] });
      try {
        const next = await runImageGenCall(
          toolCall,
          argsJson,
          currentResult.history,
          version,
          (images) => {
            setRetry((prev) =>
              prev.status === "running"
                ? { ...prev, streamingImages: images }
                : prev,
            );
          },
          (progress) =>
            setRetry((prev) =>
              prev.status === "running" ? { ...prev, progress } : prev,
            ),
        );
        setRefEdit(null);
        setOutput(next);
        setRetry({ status: "idle" });
      } catch (error) {
        setRetry({
          status: "failed",
          error: getErrorMessage(error),
          argsJson,
          history: imageGenRetryHistory(error, currentResult.history),
        });
      } finally {
        retrying.current = false;
      }
    },
    [toolCall, currentResult.history, options.canRun, retry.status],
  );

  const handleVariant = useCallback((): void => {
    if (!options.canVary) return;
    try {
      void handleGenerate(withVariantSeed(currentArgs, randomVariantSeed()));
    } catch (error) {
      setRetry({
        status: "failed",
        error: getErrorMessage(error),
        argsJson: currentArgs,
        history: imageGenRetryHistory(error, currentResult.history),
      });
    }
  }, [handleGenerate, currentArgs, options.canVary, currentResult.history]);

  const handleRegenerateWithRef = useCallback(async (): Promise<void> => {
    if (
      !options.canReference ||
      !refEdit?.item.image ||
      retry.status === "running"
    )
      return;
    setRetry({ status: "running", streamingImages: [] });
    try {
      const next = await withReferenceImage(
        currentArgs,
        refEdit.item.image,
        refEdit.prompt,
        window.snow.resolveLibraryImage,
        currentResult,
      );
      setRefEdit(null);
      await handleGenerate(next);
    } catch (error) {
      // 尚未构造出参考图请求，恢复原状态及其路由，不把原始文生图当换图重发。
      setRetry(retry);
      setRefEdit({ ...refEdit, error: getErrorMessage(error) });
    }
  }, [
    refEdit,
    retry,
    currentArgs,
    handleGenerate,
    currentResult,
    options.canReference,
  ]);

  // 图片真实宽高比探测：index → width/height，加载完成后驱动卡片比例
  const [ratios, setRatios] = useState<Record<number, number>>({});

  const handleImageLoad = useCallback((index: number) => {
    return (event: React.SyntheticEvent<HTMLImageElement>): void => {
      const img = event.currentTarget;
      if (img.naturalWidth <= 0 || img.naturalHeight <= 0) {
        return;
      }
      const ratio = img.naturalWidth / img.naturalHeight;
      setRatios((prev) =>
        prev[index] === ratio ? prev : { ...prev, [index]: ratio },
      );
    };
  }, []);

  // 同批并行生成的图片统一展示比例：取已加载比例的中位数，避免个别图抖动
  const unifiedRatio = useMemo(() => {
    const values = Object.values(ratios).filter(
      (value) => Number.isFinite(value) && value > 0,
    );
    if (values.length === 0) {
      return null;
    }
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  }, [ratios]);

  // 极端比例适配：超宽通栏展示；超窄限高展示（容器查询按真实比例计算高度）
  const figureClassName = `tool-call-imagegen-figure${
    unifiedRatio !== null && unifiedRatio > IMG_WIDE_RATIO
      ? " tool-call-imagegen-figure-wide"
      : unifiedRatio !== null && unifiedRatio < IMG_TALL_RATIO
        ? " tool-call-imagegen-figure-tall"
        : ""
  }`;
  const figureStyle =
    unifiedRatio !== null
      ? ({ "--img-ar": unifiedRatio } as React.CSSProperties)
      : undefined;

  const parsedArgs = useMemo(
    () => parseImageGenArgs(currentArgs),
    [currentArgs],
  );
  const parsedResult =
    retry.status === "running" ? { type: "empty" as const } : currentResult;
  const historyPanel = (
    <ImageGenHistoryPanel
      result={currentResult}
      options={options}
      failed={retry.status === "failed" ? retry.error : undefined}
      onRun={(version) =>
        void handleGenerate(
          retry.status === "failed" ? retry.argsJson : currentArgs,
          version,
        )
      }
    />
  );

  const hasError = parsedResult.type === "error";
  const effectiveStatus = hasError ? "error" : toolCall.status;

  // 流式预览：重试中优先用重试的实时图，否则用会话里已记录的
  const streamingImages =
    retry.status === "running"
      ? retry.streamingImages
      : (toolCall.streamingImages ?? []);

  // 画廊统一展示项：本地图片（data / path）+ 远程 URL。
  // 远程图经 img-proxy:// 代理加载（CSP 放行、主进程转发、无 CORS 限制），
  // 与本地图同规格展示；链接失效时降级为占位（原始链接列表仍保留兜底）。
  const galleryItems = useMemo<GalleryItem[]>(() => {
    if (parsedResult.type !== "success") {
      return [];
    }
    const items: GalleryItem[] = [];
    for (const image of parsedResult.images) {
      items.push({
        key: image.path ?? `img-${image.data.length}`,
        src: generatedImageSrc(image),
        image,
      });
    }
    for (const url of parsedResult.remoteUrls) {
      items.push({
        key: `remote-${url}`,
        src: imageProxyUrl(url),
        remoteUrl: url,
      });
    }
    return items;
  }, [parsedResult]);

  // 复制参数 / 复制图片 / 全部保存 / 灯箱复制：与并行图集共用同一套副作用
  const {
    copiedArgs,
    handleCopyArgs,
    copyingImage,
    copiedImage,
    handleCopyImage,
    downloadingAll,
    handleDownloadAll,
    copyingLightbox,
    copiedLightbox,
    handleCopyLightbox,
  } = useImageGenActions({
    argsText: currentArgs,
    sources: galleryItems.map((item) => ({
      src: item.src,
      libraryPath: item.image?.path?.startsWith("image/")
        ? item.image.path
        : undefined,
    })),
  });

  // 远程图加载失败（链接过期/403 等）的记录：按 key 降级为占位展示
  const [failedRemotes, setFailedRemotes] = useState<Set<string>>(new Set());
  const handleRemoteError = useCallback((key: string) => {
    setFailedRemotes((prev) => (prev.has(key) ? prev : new Set(prev).add(key)));
  }, []);

  const prompt = parsedArgs?.prompt ?? "";
  const imageCount =
    parsedResult.type === "success" ? parsedResult.imageCount : 0;

  // 参考图展示来源：requestImages（逐请求独立参考图）时展示第 1 组并注明
  // 总组数，否则展示顶层 images（所有请求共用）
  const hasRequestImages =
    parsedArgs?.requestImages !== undefined &&
    parsedArgs.requestImages.length > 0;
  const refImages = hasRequestImages
    ? parsedArgs!.requestImages![0]
    : parsedArgs?.images;
  const refGroupCount = hasRequestImages
    ? parsedArgs!.requestImages!.length
    : 0;

  const refImagesBlock =
    refImages && refImages.length > 0 ? (
      <div className="tool-call-imagegen-refs">
        <span className="tool-call-imagegen-refs-label">
          <ImageIcon size={10} aria-hidden="true" />
          {t("toolCall.imagegen.refImages", {
            values: { count: refImages.length },
          })}
          {refGroupCount > 0
            ? ` · ${t("toolCall.imagegen.refGroups", {
                values: { count: refGroupCount },
              })}`
            : ""}
        </span>
        <div className="tool-call-imagegen-refs-grid">
          {refImages.map((image, index) => {
            const src = referenceImageSrc(image);
            return (
              <div
                key={`${index}-${image.path ?? image.data.length}`}
                className="tool-call-imagegen-ref-thumb"
                title={image.path ?? undefined}
              >
                {src ? (
                  <img
                    src={src}
                    alt={`${t("toolCall.imagegen.refImage")} ${index + 1}`}
                  />
                ) : (
                  <span className="tool-call-imagegen-ref-placeholder">
                    <ImageIcon size={14} aria-hidden="true" />
                    {index + 1}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </div>
    ) : null;

  // 生效参数：引擎从提交图读回，只有按工作流出图的 provider 才有
  const effectiveParams =
    parsedResult.type === "success" ? parsedResult.effectiveParams : undefined;

  // 折叠详情只保留「实际提交 / 参考图落点」：
  // 尺寸、负向提示词已经是提示词与参数区的一等字段，不再藏进折叠层。
  const workflowDetails =
    effectiveParams &&
    (effectiveParams.applied?.length ||
      effectiveParams.referenceSlots?.length) ? (
      <details className="tool-call-imagegen-workflow-details">
        <summary>{t("toolCall.imagegen.workflowDetails")}</summary>
        {effectiveParams.applied?.length ? (
          <>
            <span className="tool-call-imagegen-param-label">
              {t("toolCall.imagegen.appliedParams")}
            </span>
            {effectiveParams.applied.map((item) => (
              <div key={item.name} className="tool-call-imagegen-detail-row">
                <span
                  className="tool-call-imagegen-detail-name"
                  title={item.target}
                >
                  {item.description?.trim() || item.name}
                </span>
                <code className="tool-call-imagegen-param-value">
                  {formatParamValue(item.value)}
                </code>
              </div>
            ))}
          </>
        ) : null}
        {effectiveParams.referenceSlots?.length ? (
          <>
            <span className="tool-call-imagegen-param-label">
              {t("toolCall.imagegen.referenceSlots")}
            </span>
            {effectiveParams.referenceSlots.map((slot) => (
              <div
                key={`slot-${slot.index}`}
                className="tool-call-imagegen-detail-row"
              >
                <span className="tool-call-imagegen-detail-name">
                  #{slot.index}
                </span>
                <code className="tool-call-imagegen-param-value">
                  {slot.target ?? "—"}
                </code>
              </div>
            ))}
          </>
        ) : null}
      </details>
    ) : null;

  // 提示词与参数区（正向 / 负向分行 + 生效参数标签）：所有分支共用同一视图
  const promptParamsBlock = (
    <ImageGenPromptParams
      args={parsedArgs}
      effective={effectiveParams}
      showRequestTags
      details={workflowDetails}
    />
  );

  // 生成中 / 失败分支额外展示参考图（成功分支的产出就是图，不再重复参考图）
  const paramsBlock = (
    <>
      {promptParamsBlock}
      {refImagesBlock}
    </>
  );

  // 失败原因分类：本地化标题（i18n）+ 原始英文详情（后端完整消息）。
  const classifiedError = useMemo(
    () =>
      parsedResult.type === "error"
        ? classifyImageGenError(parsedResult.message)
        : null,
    [parsedResult],
  );

  // 灯箱：挂载到 document.body，确保 fixed 定位始终相对视口，
  // 无论页面滚动到何处都保持水平 + 垂直居中。
  /** 灯箱在同批次图片间切换（delta ±1），越界不响应 */
  const lightboxDelta = useCallback(
    (delta: number): void => {
      if (lightboxIndex < 0) {
        return;
      }
      const next = lightboxIndex + delta;
      if (next < 0 || next >= galleryItems.length) {
        return;
      }
      const item = galleryItems[next];
      setLightbox(
        item.image
          ? { kind: "image", image: item.image }
          : { kind: "remote", url: item.remoteUrl! },
      );
      setLightboxIndex(next);
    },
    [lightboxIndex, galleryItems],
  );

  /** 关闭灯箱（同时重置切换索引） */
  const closeLightbox = useCallback(() => {
    setLightbox(null);
    setLightboxIndex(-1);
  }, []);

  const lightboxSrc = lightbox
    ? lightbox.kind === "remote"
      ? imageProxyUrl(lightbox.url)
      : generatedImageSrc(lightbox.image)
    : "";

  // Esc 关闭灯箱；方向键在同批次图片间上下/左右切换
  useEffect(() => {
    if (!lightbox) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeLightbox();
      } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
        event.preventDefault();
        lightboxDelta(-1);
      } else if (event.key === "ArrowDown" || event.key === "ArrowRight") {
        event.preventDefault();
        lightboxDelta(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightbox, lightboxDelta, closeLightbox]);

  const lightboxElement = lightbox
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
              lightboxDelta(-1);
            }}
            aria-label={t("toolCall.imagegen.prev")}
            title={t("toolCall.imagegen.prev")}
            disabled={lightboxIndex <= 0}
          >
            <ChevronLeft size={22} aria-hidden="true" />
          </button>
          {lightboxSrc ? (
            <img
              key={lightboxIndex}
              src={lightboxSrc}
              alt={t("toolCall.imagegen.generatedImage")}
              draggable={false}
              onClick={(event) => event.stopPropagation()}
            />
          ) : (
            <div className="tool-call-imagegen-lightbox-loading" role="status">
              <Loader2
                className="tool-call-icon-spinning"
                size={28}
                aria-hidden="true"
              />
              <span>{t("common.loading")}</span>
            </div>
          )}
          <button
            type="button"
            className="image-library-lightbox-nav next"
            onClick={(event) => {
              event.stopPropagation();
              lightboxDelta(1);
            }}
            aria-label={t("toolCall.imagegen.next")}
            title={t("toolCall.imagegen.next")}
            disabled={
              lightboxIndex < 0 || lightboxIndex >= galleryItems.length - 1
            }
          >
            <ChevronRight size={22} aria-hidden="true" />
          </button>
          <div
            className="tool-call-imagegen-lightbox-toolbar"
            onClick={(event) => event.stopPropagation()}
          >
            <span className="image-library-lightbox-meta">
              {lightboxIndex >= 0 && galleryItems.length > 0
                ? `${lightboxIndex + 1} / ${galleryItems.length}`
                : ""}
            </span>
            {lightboxSrc ? (
              <button
                type="button"
                className="tool-call-imagegen-download"
                onClick={() => {
                  const active =
                    lightboxIndex >= 0
                      ? galleryItems[lightboxIndex]
                      : undefined;
                  const imageKey =
                    active?.image?.path ||
                    active?.key ||
                    `imagegen-${lightboxIndex}-${lightboxSrc.slice(0, 48)}`;
                  rightPanelEvents.emit("open-image-viewer", {
                    imageKey,
                    src: lightboxSrc,
                    title: t("rightPanel.imageViewer.title", {
                      defaultValue: "图像",
                    }),
                    path: active?.image?.path,
                    mimeType: active?.image?.mimeType,
                    prompt: parsedArgs?.prompt,
                  });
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
            ) : null}
            <button
              type="button"
              className="tool-call-imagegen-download"
              onClick={() => {
                if (!lightboxSrc) {
                  return;
                }
                // data URL / http(s) / img-proxy:// 统一由工具函数解析为 Blob 保存
                downloadImageSrc(lightboxSrc).catch((error) => {
                  console.error("[imagegen] save image failed:", error);
                });
              }}
              title={t("toolCall.imagegen.download")}
              aria-label={t("toolCall.imagegen.download")}
            >
              <Download size={13} aria-hidden="true" />
              {t("toolCall.imagegen.download")}
            </button>
            <button
              type="button"
              className="tool-call-imagegen-download"
              title={t("toolCall.imagegen.copyImageHint")}
              disabled={copyingLightbox}
              onClick={() => void handleCopyLightbox(lightboxSrc)}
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
                ? t("toolCall.imagegen.imageCopied")
                : t("toolCall.imagegen.copyImage")}
            </button>
            <button
              type="button"
              className="tool-call-imagegen-lightbox-close"
              onClick={closeLightbox}
              aria-label={t("toolCall.imagegen.close")}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        </div>,
        document.body,
      )
    : null;

  // 成功且有图片（本地或远程 URL）：直接以相框画廊展示，不再渲染工具卡片头部
  if (parsedResult.type === "success" && galleryItems.length > 0) {
    const resultImageCount = galleryItems.length;
    const effectiveModel = parsedResult.model || parsedArgs?.model || "";
    const toolbarParams = [
      parsedArgs?.size,
      parsedArgs?.quality,
      parsedArgs?.background === "transparent" ? "transparent" : undefined,
      parsedArgs?.thinkingLevel,
    ].filter((val): val is string => Boolean(val && val.trim()));
    // 并行生成的多张图共享同一宽度：按数量分档列数（见 columnsForCount），
    // 整批作为一个图块占满消息可用宽度，而非每张图独立小列
    const gridStyle =
      resultImageCount > 1
        ? ({
            gridTemplateColumns: `repeat(${columnsForCount(
              resultImageCount,
            )}, minmax(0, 1fr))`,
          } as React.CSSProperties)
        : undefined;
    return (
      <div className="tool-call-imagegen tool-call-imagegen-result">
        <ImageGenToolbar
          imageCount={resultImageCount}
          seed={gallerySlotParams(parsedArgs, effectiveParams).seed}
          seedSource={effectiveParams?.seedSource}
          variantRunning={retry.status === "running"}
          onVariant={options.canVary ? handleVariant : undefined}
          onCopyArgs={() => void handleCopyArgs()}
          copiedArgs={copiedArgs}
          onCopyImage={() => void handleCopyImage()}
          copyingImage={copyingImage}
          copiedImage={copiedImage}
          onDownloadAll={() => void handleDownloadAll()}
          downloadingAll={downloadingAll}
          hasImages={galleryItems.length > 0}
        />
        <div
          className={`tool-call-imagegen-grid${
            resultImageCount === 1 ? " tool-call-imagegen-grid-single" : ""
          }`}
          style={gridStyle}
        >
          {galleryItems.map((item, index) => {
            const failed = Boolean(
              item.remoteUrl && failedRemotes.has(item.key),
            );
            return (
              <figure
                key={item.key}
                className={figureClassName}
                style={figureStyle}
              >
                {index === 0 && (effectiveModel || toolbarParams.length > 0) ? (
                  <div className="tool-call-imagegen-figure-meta">
                    {effectiveModel ? (
                      <span
                        className="tool-call-imagegen-model-chip"
                        title={effectiveModel}
                      >
                        <ModelBrandIcon model={effectiveModel} size={13} />
                        <span className="tool-call-imagegen-model-name">
                          {effectiveModel}
                        </span>
                      </span>
                    ) : null}
                    {toolbarParams.map((param) => (
                      <span
                        key={param}
                        className="tool-call-imagegen-param-chip"
                      >
                        {param}
                      </span>
                    ))}
                  </div>
                ) : null}
                <div className="tool-call-imagegen-frame">
                  <button
                    type="button"
                    className="tool-call-imagegen-thumb"
                    onClick={() => {
                      if (failed && item.remoteUrl) {
                        // 链接已失效：直接打开原始 URL（浏览器可尝试重试/登录）
                        window.open(
                          item.remoteUrl,
                          "_blank",
                          "noopener,noreferrer",
                        );
                        return;
                      }
                      item.image
                        ? setLightbox({ kind: "image", image: item.image })
                        : setLightbox({ kind: "remote", url: item.remoteUrl! });
                      setLightboxIndex(index);
                    }}
                    title={t("toolCall.imagegen.zoom")}
                    aria-label={t("toolCall.imagegen.zoom")}
                  >
                    {failed ? (
                      <div className="tool-call-imagegen-remote-fallback">
                        <Link2 size={18} aria-hidden="true" />
                        <span>{t("toolCall.imagegen.remoteFailed")}</span>
                      </div>
                    ) : (
                      <img
                        src={item.src}
                        alt={`${t("toolCall.imagegen.generatedImage")} ${
                          index + 1
                        }`}
                        onLoad={handleImageLoad(index)}
                        onError={
                          item.remoteUrl
                            ? () => handleRemoteError(item.key)
                            : undefined
                        }
                      />
                    )}
                    {resultImageCount > 1 ? (
                      <span className="tool-call-imagegen-badge">
                        {index + 1}
                      </span>
                    ) : null}
                  </button>
                  {!failed ? (
                    <button
                      type="button"
                      className="tool-call-imagegen-hover-edit"
                      onClick={(event) => {
                        event.stopPropagation();
                        const imageKey =
                          item.image?.path ||
                          item.key ||
                          `imagegen-${index}-${item.src.slice(0, 48)}`;
                        rightPanelEvents.emit("open-image-viewer", {
                          imageKey,
                          src: item.src,
                          title: t("rightPanel.imageViewer.title", {
                            defaultValue: "图像",
                          }),
                          path: item.image?.path,
                          mimeType: item.image?.mimeType,
                          prompt: parsedArgs?.prompt,
                        });
                      }}
                      title={
                        capability.canAiEdit
                          ? t("rightPanel.imageViewer.editAction", {
                              defaultValue: "编辑",
                            })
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
                  ) : null}
                </div>
                {item.image && options.canReference ? (
                  <button
                    type="button"
                    className="tool-call-imagegen-figure-edit"
                    onClick={(event) => {
                      event.stopPropagation();
                      setRefEdit({
                        item,
                        prompt: parsedArgs?.prompt ?? "",
                      });
                    }}
                    title={t("toolCall.imagegen.refEdit")}
                    aria-label={t("toolCall.imagegen.refEdit")}
                  >
                    <ImageIcon size={11} aria-hidden="true" />
                  </button>
                ) : null}
              </figure>
            );
          })}
        </div>

        {/* 成功视图也必须展示本次请求意图与实际生效参数：图片只是结果，
            看不到提示词就无法判断 agent 传对了没有。 */}
        {promptParamsBlock}
        {historyPanel}

        {parsedResult.remoteUrls.length > 0 ? (
          <div className="tool-call-imagegen-remote">
            <span className="tool-call-imagegen-remote-label">
              <Link2 size={10} aria-hidden="true" />
              {t("toolCall.imagegen.remoteUrls")}
            </span>
            {parsedResult.remoteUrls.map((url, index) => (
              <a
                key={url}
                className="tool-call-imagegen-remote-link"
                href={url}
                target="_blank"
                rel="noreferrer"
              >
                {truncateLabel(url, 80)}
                {index + 1 < parsedResult.remoteUrls.length ? " · " : ""}
              </a>
            ))}
          </div>
        ) : null}

        {/* 以图为参考重生成（轻量图生图工作台） */}
        {refEdit && options.canReference ? (
          <div className="tool-call-imagegen-edit-panel">
            <span className="tool-call-imagegen-edit-title">
              {t("toolCall.imagegen.refEditTitle")}
            </span>
            <div className="tool-call-imagegen-edit-row">
              <div className="tool-call-imagegen-edit-thumb">
                {refEdit.item.src ? (
                  <img src={refEdit.item.src} alt="" />
                ) : (
                  <ImageIcon size={16} aria-hidden="true" />
                )}
              </div>
              <textarea
                value={refEdit.prompt}
                onChange={(event) =>
                  setRefEdit({ ...refEdit, prompt: event.target.value })
                }
                placeholder={t("toolCall.imagegen.editPromptPlaceholder")}
                rows={2}
              />
            </div>
            {refEdit.error ? (
              <div role="alert" className="tool-call-error">
                {refEdit.error}
              </div>
            ) : null}
            <div className="tool-call-imagegen-edit-actions">
              <button
                type="button"
                className="tool-call-imagegen-edit-go"
                onClick={handleRegenerateWithRef}
                disabled={retry.status === "running"}
              >
                <Sparkles size={12} aria-hidden="true" />
                {t("toolCall.imagegen.regenerate")}
              </button>
              <button
                type="button"
                className="tool-call-imagegen-edit-cancel"
                onClick={() => setRefEdit(null)}
              >
                {t("common.cancel")}
              </button>
            </div>
          </div>
        ) : null}

        {lightboxElement}
      </div>
    );
  }

  // 生成中（等待/执行/流式预览）：参数区 + 实时预览同框展示，
  // 提示词 / 参考图 / 参数标签不再等生成完成才可见
  const generationLabel = t(
    retry.status === "running"
      ? "toolCall.imagegen.generating"
      : imageGenerationStatusKey(toolCall),
  );
  const isGenerating =
    !hasError &&
    (toolCall.status === "pending" ||
      toolCall.status === "running" ||
      retry.status === "running" ||
      parsedResult.type === "pending");
  if (isGenerating && parsedResult.type !== "success") {
    const progress =
      retry.status === "running" ? retry.progress : liveComfyProgress(toolCall);
    const text = progress && comfyProgressText(progress, t);
    const latestStream =
      streamingImages.length > 0
        ? streamingImages[streamingImages.length - 1]
        : null;
    return (
      <div className="tool-call-imagegen tool-call-imagegen-result">
        {paramsBlock}
        <div className="tool-call-imagegen-grid tool-call-imagegen-grid-single">
          <figure className={figureClassName} style={figureStyle}>
            <div className="tool-call-imagegen-thumb tool-call-imagegen-thumb-static">
              {latestStream ? (
                <img
                  src={`data:${latestStream.mimeType};base64,${latestStream.data}`}
                  alt={t("toolCall.imagegen.streamingPreview")}
                  onLoad={handleImageLoad(0)}
                />
              ) : (
                <div className="tool-call-imagegen-placeholder">
                  <Loader2
                    className="tool-call-icon-spinning"
                    size={22}
                    aria-hidden="true"
                  />
                  <span>{text?.phase ?? generationLabel}</span>
                </div>
              )}
            </div>
            {text ? (
              <ComfyProgressCaption text={text} />
            ) : (
              <figcaption className="tool-call-imagegen-figure-caption">
                <span className="tool-call-imagegen-figure-index">
                  {streamingImages.length > 0 ? streamingImages.length : "…"}
                </span>
                <span className="tool-call-imagegen-figure-label">
                  {latestStream
                    ? t("toolCall.imagegen.streamingPreview")
                    : generationLabel}
                </span>
                <span aria-hidden="true" />
              </figcaption>
            )}
          </figure>
        </div>
      </div>
    );
  }

  return (
    <ToolCallNode
      toolName={toolCall.name}
      badgeName={t("toolCall.imagegen.name")}
      category="image"
      displayName={prompt ? truncateLabel(prompt, 60) : undefined}
      displayNameTitle={prompt || undefined}
      status={effectiveStatus}
      meta={
        parsedResult.type === "success" ? (
          <span className="tool-call-imagegen-count">
            <ImageIcon size={10} aria-hidden="true" />
            {t("toolCall.imagegen.count", {
              values: { count: imageCount },
            })}
          </span>
        ) : null
      }
      className="tool-call-imagegen"
    >
      <div className="tool-call-body tool-call-imagegen-body">
        {/* 生图参数（生成中与完成后共用，见上方 paramsBlock） */}
        {paramsBlock}

        {parsedResult.type === "error" && classifiedError ? (
          <div className="tool-call-error">
            <AlertCircle size={12} aria-hidden="true" />
            <span className="tool-call-error-summary">
              <span className="tool-call-error-title">
                {t(imageGenErrorTitleKey(classifiedError.kind))}
              </span>
              <span className="tool-call-error-detail">
                {classifiedError.detail ||
                  t(`rightPanel.aiDrawing.errorHint.${classifiedError.kind}`)}
              </span>
            </span>
          </div>
        ) : null}

        {historyPanel}

        {/* 远程图片链接（兼容返回 url 的端点） */}
        {parsedResult.type === "success" &&
        parsedResult.remoteUrls.length > 0 ? (
          <div className="tool-call-imagegen-remote">
            <span className="tool-call-imagegen-remote-label">
              <Link2 size={10} aria-hidden="true" />
              {t("toolCall.imagegen.remoteUrls")}
            </span>
            {parsedResult.remoteUrls.map((url, index) => (
              <a
                key={url}
                className="tool-call-imagegen-remote-link"
                href={url}
                target="_blank"
                rel="noreferrer"
              >
                {truncateLabel(url, 80)}
                {index + 1 < parsedResult.remoteUrls.length ? " · " : ""}
              </a>
            ))}
          </div>
        ) : null}

        {/* 原始结果兜底 */}
        {parsedResult.type === "raw" ? (
          <section className="tool-call-section">
            <span className="tool-call-section-label">
              {t("toolCall.imagegen.result")}
            </span>
            <pre className="tool-call-section-pre">{parsedResult.text}</pre>
          </section>
        ) : null}
      </div>

      {lightboxElement}
    </ToolCallNode>
  );
};
