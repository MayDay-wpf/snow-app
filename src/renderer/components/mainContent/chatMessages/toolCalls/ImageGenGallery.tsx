/**
 * ImageGenGallery —— 并行 imagegen-generate 调用合并画廊。
 *
 * 上游服务商通常不支持单次调用多图（n>1 / prompts 数组），多图场景完全由
 * 并行的独立调用构成。若每个调用各自渲染成单张卡片，会纵向堆叠占用大量
 * 空间；本组件把同一轮并行调用合并为一个统一网格：
 *
 *   - 生成中：每个调用显示占位卡（序号 + loading / 流式预览），一行排开；
 *   - 完成后：图片逐个填充进网格，列数按总数分档（2-4 一张行 / 5-6 三列 /
 *     7-8 四列），整批作为一个图块占满消息可用宽度；
 *   - 失败/空结果：对应格子显示错误摘要或空占位，不影响其他格子。
 *
 * 与单图卡片（ImageGenToolCall）共用 ImageGenToolbar / ImageGenPromptParams /
 * useImageGenActions / runImageGenCall：图集此前完全没有操作入口，「生成变体」
 * 在这里解释为「仅对允许变体的成功调用并行重跑」，结果只落在本地状态，不写回会话。
 */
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
  X,
} from "lucide-react";
import { useI18n } from "../../../../i18n";
import { downloadImageSrc } from "../../../../utils/imageDownload";
import { imageProxyUrl } from "../../../../utils/imageProxyUrl";
import type { ToolCallInfo } from "../utils/conversationTypes";
import { getErrorMessage } from "../utils/conversationHelpers";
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
  type ImageGenRunOptions,
  type ImageGenOutput,
  type ImageGenVersionMode,
} from "./imagegenRun";
import { ImageGenHistoryPanel } from "./ImageGenHistoryPanel";
import { useImageGenActions } from "./useImageGenActions";
import {
  columnsForCount,
  galleryArgsText,
  galleryCommonDiff,
  galleryCommonParams,
  galleryCommonSeed,
  galleryRequestTags,
  gallerySlotParams,
  galleryVaryingParams,
  generatedImageSrc,
  imageGenFailureText,
  parseImageGenArgs,
  parseImageGenResult,
  randomVariantSeed,
  resolveNegativePrompt,
  truncateLabel,
  withVariantSeed,
  type EffectiveImageParams,
  type GallerySlotParam,
  type GeneratedImage,
  type LightboxTarget,
  type ParsedImageGenArgs,
  type ParsedImageGenResult,
} from "./imagegenUtils";

type ImageGenGalleryProps = {
  /** 同一轮并行的 imagegen-generate 调用（≥2 个，由 AiResponse 分组保证）。 */
  toolCalls: ToolCallInfo[];
};

/** 单格本地重跑状态：只影响这一格，不写回会话。 */
type SlotRun = { output?: ImageGenOutput } & (
  | {
      status: "running";
      streaming: { mimeType: string; data: string } | null;
      progress?: ComfyProgress;
    }
  | { status: "done" }
  | {
      status: "failed";
      error: string;
      argsJson: string;
      history: ReturnType<typeof imageGenRetryHistory>;
    }
);

/** 画廊格子：一个图片贡献一格（成功图 / 生成中占位 / 错误 / 空结果）。 */
type GallerySlot =
  | {
      kind: "image";
      key: string;
      /** 所属调用（图注差异参数、逐格操作按调用归组） */
      callKey: string;
      callIndex: number;
      image?: GeneratedImage;
      remoteUrl?: string;
      promptLabel: string;
    }
  | {
      kind: "loading";
      key: string;
      callKey: string;
      callIndex: number;
      statusKey: string;
      progress?: ComfyProgress;
      streaming: { mimeType: string; data: string } | null;
      promptLabel: string;
    }
  | {
      kind: "error";
      key: string;
      callKey: string;
      callIndex: number;
      message: string;
      promptLabel: string;
    }
  | {
      kind: "empty";
      key: string;
      callKey: string;
      callIndex: number;
      promptLabel: string;
    };

/** 单次调用的聚合视图：重跑状态覆盖原结果。 */
type GalleryCall = {
  key: string;
  index: number;
  toolCall: ToolCallInfo;
  argsJson: string;
  args: ParsedImageGenArgs | null;
  run?: SlotRun;
  parsed: ParsedImageGenResult;
  options: ImageGenRunOptions;
};

const callKeyOf = (toolCall: ToolCallInfo, index: number): string =>
  JSON.stringify([
    toolCall.interactionId || toolCall.callId || index,
    toolCall.callId,
    toolCall.imageGenerationTaskId,
  ]);

const effectiveOf = (call: GalleryCall): EffectiveImageParams | undefined =>
  call.parsed.type === "success" ? call.parsed.effectiveParams : undefined;

export const ImageGenGallery = ({
  toolCalls,
}: ImageGenGalleryProps): React.JSX.Element => {
  const { t } = useI18n();
  const [lightbox, setLightbox] = useState<LightboxTarget | null>(null);
  /** 灯箱当前图片在 slots 中的索引（-1 = 未打开），同批次切换用 */
  const [lightboxIndex, setLightboxIndex] = useState(-1);

  /** 逐调用重跑状态（局部覆盖，不写回会话） */
  const runningKeys = useRef(new Set<string>());
  const [runs, setRuns] = useState<Record<string, SlotRun>>({});

  // 图片真实宽高比探测：slotKey → ratio，加载完成后驱动卡片比例
  const [ratios, setRatios] = useState<Record<string, number>>({});

  const handleImageLoad = useCallback((slotKey: string) => {
    return (event: React.SyntheticEvent<HTMLImageElement>): void => {
      const img = event.currentTarget;
      if (img.naturalWidth <= 0 || img.naturalHeight <= 0) {
        return;
      }
      const ratio = img.naturalWidth / img.naturalHeight;
      setRatios((prev) =>
        prev[slotKey] === ratio ? prev : { ...prev, [slotKey]: ratio },
      );
    };
  }, []);

  // 每个调用的聚合视图：本地重跑结果优先于会话里的原结果
  const calls = useMemo<GalleryCall[]>(
    () =>
      toolCalls.map((toolCall, index) => {
        const key = callKeyOf(toolCall, index);
        const run = runs[key];
        const argsJson = run?.output?.argsJson ?? toolCall.arguments;
        const source =
          run?.output?.parsed ?? parseImageGenResult(toolCall.result);
        const parsed =
          run?.status === "failed"
            ? { ...source, history: run.history }
            : source;
        return {
          key,
          index,
          toolCall,
          argsJson,
          args: parseImageGenArgs(argsJson),
          run,
          parsed,
          options: imageGenRunOptions(
            run?.status === "failed" ? run.argsJson : argsJson,
            parsed,
          ),
        };
      }),
    [toolCalls, runs],
  );

  // 构建展示格：保持调用顺序，每个调用至少贡献一格
  const slots = useMemo<GallerySlot[]>(() => {
    const result: GallerySlot[] = [];
    for (const call of calls) {
      const promptLabel = call.args?.prompt ?? "";
      const base = {
        callKey: call.key,
        callIndex: call.index,
        promptLabel,
      };

      if (call.run?.status === "running") {
        result.push({
          ...base,
          kind: "loading",
          key: `${call.key}-rerun`,
          statusKey: "toolCall.imagegen.generating",
          progress: call.run.progress,
          streaming: call.run.streaming,
        });
        continue;
      }
      const parsedResult = call.parsed;
      if (parsedResult.type === "success") {
        const entries: Array<{
          key: string;
          image?: GeneratedImage;
          remoteUrl?: string;
        }> = [];
        for (const [imgIndex, image] of parsedResult.images.entries()) {
          entries.push({ key: `${call.key}-img-${imgIndex}`, image });
        }
        for (const [urlIndex, url] of parsedResult.remoteUrls.entries()) {
          entries.push({
            key: `${call.key}-remote-${urlIndex}`,
            remoteUrl: url,
          });
        }
        if (entries.length === 0) {
          // success 但无图（理论不可达，parseImageGenResult 保证有图才 success），兜底
          result.push({ ...base, kind: "empty", key: `${call.key}-empty` });
        } else {
          for (const entry of entries) {
            result.push({
              ...base,
              kind: "image",
              key: entry.key,
              image: entry.image,
              remoteUrl: entry.remoteUrl,
            });
          }
        }
      } else if (parsedResult.type === "error") {
        result.push({
          ...base,
          kind: "error",
          key: `${call.key}-error`,
          message: imageGenFailureText(parsedResult.message, t),
        });
      } else if (
        call.toolCall.status === "pending" ||
        call.toolCall.status === "running" ||
        // 异步模式：工具调用早已返回（卡片状态为 completed），但 result
        // 仍是 {status:"pending",taskId} —— 后台任务生成中，格子保持 loading。
        parsedResult.type === "pending"
      ) {
        const streaming = call.toolCall.streamingImages ?? [];
        result.push({
          ...base,
          kind: "loading",
          key: `${call.key}-loading`,
          statusKey: imageGenerationStatusKey(call.toolCall),
          progress: liveComfyProgress(call.toolCall),
          streaming:
            streaming.length > 0 ? streaming[streaming.length - 1] : null,
        });
      } else {
        // completed 但结果为空/无法解析（raw 兜底）：空占位
        result.push({ ...base, kind: "empty", key: `${call.key}-empty` });
      }
    }
    return result;
  }, [calls, t]);

  // 失败、空白和未完成的调用没有生效值，不拿它们的请求值证明全组一致。
  const entries = useMemo(
    () =>
      calls.map((call) => ({
        args: call.parsed.type === "success" ? call.args : null,
        effective: effectiveOf(call),
      })),
    [calls],
  );
  const slotParams = useMemo(
    () =>
      entries.map(({ args, effective }) => gallerySlotParams(args, effective)),
    [entries],
  );
  const varyingByCall = useMemo(
    () => galleryVaryingParams(slotParams),
    [slotParams],
  );

  // 生效参数区只展示所有调用一致的项：差异项已经在各自图注里
  const commonEffective = useMemo<EffectiveImageParams | undefined>(() => {
    const seed = galleryCommonSeed(entries);
    const defined = entries
      .map(({ effective }) => effective)
      .filter((value): value is EffectiveImageParams => value !== undefined);
    if (defined.length === 0) return seed;
    const first = defined[0];
    const common = galleryCommonParams(slotParams);
    const pick = (name: string): string | undefined =>
      common.find((item) => item.name === name)?.value;

    const result: EffectiveImageParams = { ...seed };
    if (
      defined.length === entries.length &&
      defined.every((item) => item.workflow === first.workflow) &&
      first.workflow
    ) {
      result.workflow = first.workflow;
    }
    if (pick("steps") !== undefined && first.steps !== undefined) {
      result.steps = first.steps;
    }
    if (pick("cfg") !== undefined && first.cfg !== undefined) {
      result.cfg = first.cfg;
    }
    const size = pick("size");
    if (size) {
      const [width, height] = size.split("×").map((part) => Number(part));
      if (Number.isFinite(width) && Number.isFinite(height)) {
        result.width = width;
        result.height = height;
      }
    }
    const diff = galleryCommonDiff(entries);
    if (diff) result.diff = diff;
    return Object.keys(result).length > 0 ? result : undefined;
  }, [entries, slotParams]);

  // 提示词：各调用一致时只显示一次，不同则按调用顺序逐条列出
  const promptTexts = useMemo(() => {
    const list = calls
      .map((call) =>
        (call.args?.prompts?.[0] ?? call.args?.prompt ?? "").trim(),
      )
      .filter((text) => text !== "");
    if (list.length === 0) {
      return [];
    }
    const unique = Array.from(new Set(list));
    return unique.length === 1 ? [unique[0]] : list;
  }, [calls]);

  // 负向词：逐调用判定来源后去重（模板负向词通常各格一致）
  const negativeLines = useMemo(
    () =>
      calls.map((call) => resolveNegativePrompt(effectiveOf(call), call.args)),
    [calls],
  );

  // ------------------------------------------------------------------
  // 操作：复制参数（整批）/ 复制图片（首张）/ 全部保存 / 逐格复制
  // ------------------------------------------------------------------
  const argsText = useMemo(() => galleryArgsText(calls), [calls]);

  const actionSources = useMemo(
    () =>
      slots
        .filter((slot) => slot.kind === "image")
        .map((slot) => {
          const imageSlot = slot as Extract<GallerySlot, { kind: "image" }>;
          return {
            src: imageSlot.image
              ? generatedImageSrc(imageSlot.image)
              : imageSlot.remoteUrl
                ? imageProxyUrl(imageSlot.remoteUrl)
                : "",
            libraryPath: imageSlot.image?.path?.startsWith("image/")
              ? imageSlot.image.path
              : undefined,
          };
        })
        .filter((source) => source.src !== ""),
    [slots],
  );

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
    copyingKey,
    copiedKey,
    handleCopySource,
  } = useImageGenActions({ argsText, sources: actionSources });

  // 等原调用全部收尾再允许整批变体，否则尚未返回的指纹会被跳过。
  const variantRunning = slots.some((slot) => slot.kind === "loading");
  const variantCalls = calls.filter(
    (call) => call.options.canVary && call.run?.status !== "failed",
  );
  const runCall = async (
    call: GalleryCall,
    mode: ImageGenVersionMode | "variant",
  ): Promise<void> => {
    if (
      variantRunning ||
      !call.options.canRun ||
      (mode === "variant" && !call.options.canVary)
    )
      return;
    const { key, run, parsed, toolCall } = call;
    if (runningKeys.current.has(key)) return;
    runningKeys.current.add(key);
    const output = run?.output;
    let argsJson = call.argsJson;
    try {
      if (mode === "variant")
        argsJson = withVariantSeed(argsJson, randomVariantSeed());
      else if (run?.status === "failed") argsJson = run.argsJson;
      setRuns((prev) => ({
        ...prev,
        [key]: { status: "running", streaming: null, output },
      }));
      const next = await runImageGenCall(
        toolCall,
        argsJson,
        parsed.history,
        mode === "latest" ? "latest" : "checked",
        (images) =>
          setRuns((prev) =>
            prev[key]?.status === "running"
              ? {
                  ...prev,
                  [key]: { ...prev[key], streaming: images.at(-1) ?? null },
                }
              : prev,
          ),
        (progress) =>
          setRuns((prev) =>
            prev[key]?.status === "running"
              ? { ...prev, [key]: { ...prev[key], progress } }
              : prev,
          ),
      );
      setRuns((prev) => ({ ...prev, [key]: { status: "done", output: next } }));
    } catch (error) {
      setRuns((prev) => ({
        ...prev,
        [key]: {
          status: "failed",
          output,
          argsJson,
          history: imageGenRetryHistory(error, parsed.history),
          error: getErrorMessage(error),
        },
      }));
    } finally {
      runningKeys.current.delete(key);
    }
  };

  const handleVariantAll = (): void => {
    for (const call of variantCalls) void runCall(call, "variant");
  };

  // 远程图加载失败的记录：按 slot key 降级为占位展示
  const [failedRemotes, setFailedRemotes] = useState<Set<string>>(new Set());
  const handleRemoteError = useCallback((key: string) => {
    setFailedRemotes((prev) => (prev.has(key) ? prev : new Set(prev).add(key)));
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

  // 极端比例适配：超宽通栏展示；超窄限高展示（容器查询按真实比例计算高度）。
  // 注意：合并画廊（多格网格）不做通栏/限高特化 —— 否则超宽图会把整行撑成
  // 单列通栏、破坏并行网格；统一按中位比例在各自格子内 contain 展示。
  const figureClassName = "tool-call-imagegen-figure";
  const figureStyle =
    unifiedRatio !== null
      ? ({ "--img-ar": unifiedRatio } as React.CSSProperties)
      : undefined;

  // 灯箱：挂载到 document.body，确保 fixed 定位始终相对视口居中
  /** 同批次可切换的图片格索引（仅 kind === "image"；loading/error/empty 跳过） */
  const navigableSlots = useMemo(
    () =>
      slots
        .map((slot, index) => (slot.kind === "image" ? index : -1))
        .filter((index) => index >= 0),
    [slots],
  );

  /** 灯箱在同批次图片间切换（delta ±1），越界不响应 */
  const lightboxDelta = useCallback(
    (delta: number): void => {
      if (lightboxIndex < 0) {
        return;
      }
      const current = navigableSlots.indexOf(lightboxIndex);
      if (current < 0) {
        return;
      }
      const next = navigableSlots[current + delta];
      if (next === undefined) {
        return;
      }
      const slot = slots[next];
      if (slot.kind !== "image") {
        return;
      }
      setLightbox(
        slot.image
          ? { kind: "image", image: slot.image }
          : { kind: "remote", url: slot.remoteUrl! },
      );
      setLightboxIndex(next);
    },
    [lightboxIndex, navigableSlots, slots],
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
            disabled={
              lightboxIndex < 0 || navigableSlots.indexOf(lightboxIndex) <= 0
            }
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
              lightboxIndex < 0 ||
              navigableSlots.indexOf(lightboxIndex) >= navigableSlots.length - 1
            }
          >
            <ChevronRight size={22} aria-hidden="true" />
          </button>
          <div
            className="tool-call-imagegen-lightbox-toolbar"
            onClick={(event) => event.stopPropagation()}
          >
            <span className="image-library-lightbox-meta">
              {lightboxIndex >= 0 && navigableSlots.length > 0
                ? `${navigableSlots.indexOf(lightboxIndex) + 1} / ${
                    navigableSlots.length
                  }`
                : ""}
            </span>
            <button
              type="button"
              className="tool-call-imagegen-download"
              onClick={() => {
                if (!lightboxSrc) {
                  return;
                }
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

  const slotCount = slots.length;
  // 工具栏计数只数真正的图片格：有格子失败时不能把错误占位也算成一张图
  const imageSlotCount = slots.filter((slot) => slot.kind === "image").length;

  // 生成中占位内容：有流式预览显示预览图，否则 loading 图标 + 状态文案
  const renderLoadingContent = (
    slot: Extract<GallerySlot, { kind: "loading" }>,
    phase?: string,
  ) =>
    slot.streaming ? (
      <img
        src={`data:${slot.streaming.mimeType};base64,${slot.streaming.data}`}
        alt={t("toolCall.imagegen.streamingPreview")}
        onLoad={handleImageLoad(slot.key)}
      />
    ) : (
      <div className="tool-call-imagegen-placeholder">
        <Loader2
          className="tool-call-icon-spinning"
          size={22}
          aria-hidden="true"
        />
        <span>{phase ?? t(slot.statusKey)}</span>
      </div>
    );

  /** 图注参数文案：`种子 20261129 · CFG 5.5` */
  const captionParamText = (params: GallerySlotParam[]): string =>
    params
      .map((param) => `${t(`toolCall.imagegen.${param.name}`)} ${param.value}`)
      .join(" · ");

  // 格子图注标签：优先展示与同批不同的参数，其次提示词截断，再退回状态文案
  const slotLabel = (slot: GallerySlot): string => {
    switch (slot.kind) {
      case "loading":
        return slot.streaming
          ? t("toolCall.imagegen.streamingPreview")
          : t(slot.statusKey);
      case "error":
        return truncateLabel(slot.message, 24);
      case "empty":
        return t("toolCall.imagegen.result");
      case "image": {
        const params = varyingByCall[slot.callIndex] ?? [];
        if (params.length > 0) {
          return captionParamText(params);
        }
        return truncateLabel(slot.promptLabel, 24);
      }
    }
  };

  return (
    <div className="tool-call-imagegen tool-call-imagegen-result tool-call-imagegen-gallery">
      <ImageGenToolbar
        imageCount={imageSlotCount}
        seed={commonEffective?.seed}
        seedSource={commonEffective?.seedSource}
        variantRunning={variantRunning}
        onVariant={variantCalls.length ? handleVariantAll : undefined}
        onCopyArgs={() => void handleCopyArgs()}
        copiedArgs={copiedArgs}
        onCopyImage={() => void handleCopyImage()}
        copyingImage={copyingImage}
        copiedImage={copiedImage}
        onDownloadAll={() => void handleDownloadAll()}
        downloadingAll={downloadingAll}
        hasImages={actionSources.length > 0}
      />

      <div
        className="tool-call-imagegen-grid tool-call-imagegen-gallery-grid"
        data-count={slotCount}
        style={{
          gridTemplateColumns: `repeat(${Math.max(
            2,
            columnsForCount(slotCount),
          )}, minmax(0, 1fr))`,
        }}
      >
        {slots.map((slot, index) => {
          const text =
            slot.kind === "loading" && slot.progress
              ? comfyProgressText(slot.progress, t)
              : undefined;
          const isImage = slot.kind === "image";
          const failed =
            isImage && slot.remoteUrl ? failedRemotes.has(slot.key) : false;
          const resolvedSrc =
            isImage && slot.image
              ? generatedImageSrc(slot.image)
              : isImage && slot.remoteUrl
                ? imageProxyUrl(slot.remoteUrl)
                : "";
          return (
            <figure
              key={slot.key}
              className={figureClassName}
              style={figureStyle}
            >
              <button
                type="button"
                className={`tool-call-imagegen-thumb${
                  isImage ? "" : " tool-call-imagegen-thumb-static"
                }`}
                onClick={() => {
                  if (!isImage) {
                    return;
                  }
                  if (failed && slot.remoteUrl) {
                    // 链接已失效：直接打开原始 URL（浏览器可尝试重试/登录）
                    window.open(
                      slot.remoteUrl,
                      "_blank",
                      "noopener,noreferrer",
                    );
                    return;
                  }
                  slot.image
                    ? setLightbox({ kind: "image", image: slot.image })
                    : setLightbox({ kind: "remote", url: slot.remoteUrl! });
                  setLightboxIndex(index);
                }}
                title={isImage ? t("toolCall.imagegen.zoom") : undefined}
                aria-label={
                  isImage
                    ? t("toolCall.imagegen.zoom")
                    : `${t("toolCall.imagegen.name")} ${index + 1}`
                }
              >
                {slot.kind === "image" ? (
                  failed ? (
                    <div className="tool-call-imagegen-remote-fallback">
                      <Link2 size={18} aria-hidden="true" />
                      <span>{t("toolCall.imagegen.remoteFailed")}</span>
                    </div>
                  ) : (
                    <img
                      src={resolvedSrc}
                      alt={`${t("toolCall.imagegen.generatedImage")} ${
                        index + 1
                      }`}
                      onLoad={handleImageLoad(slot.key)}
                      onError={
                        slot.remoteUrl
                          ? () => handleRemoteError(slot.key)
                          : undefined
                      }
                    />
                  )
                ) : slot.kind === "loading" ? (
                  renderLoadingContent(slot, text?.phase)
                ) : slot.kind === "error" ? (
                  <div className="tool-call-imagegen-placeholder">
                    <AlertCircle size={20} aria-hidden="true" />
                    <span>{truncateLabel(slot.message, 40)}</span>
                  </div>
                ) : (
                  <div className="tool-call-imagegen-placeholder">
                    <ImageIcon size={20} aria-hidden="true" />
                    <span>{t("toolCall.imagegen.result")}</span>
                  </div>
                )}
                <span className="tool-call-imagegen-badge">{index + 1}</span>
              </button>
              {isImage && resolvedSrc && !failed ? (
                <div className="tool-call-imagegen-slot-actions">
                  <button
                    type="button"
                    className="tool-call-imagegen-slot-action"
                    title={t("toolCall.imagegen.copyImageHint")}
                    aria-label={t("toolCall.imagegen.copyImage")}
                    disabled={copyingKey !== null}
                    onClick={(event) => {
                      event.stopPropagation();
                      void handleCopySource(slot.key, {
                        src: resolvedSrc,
                        libraryPath: slot.image?.path?.startsWith("image/")
                          ? slot.image.path
                          : undefined,
                      });
                    }}
                  >
                    {copyingKey === slot.key ? (
                      <Loader2
                        className="tool-call-icon-spinning"
                        size={12}
                        aria-hidden="true"
                      />
                    ) : copiedKey === slot.key ? (
                      <Check size={12} aria-hidden="true" />
                    ) : (
                      <Copy size={12} aria-hidden="true" />
                    )}
                  </button>
                  <button
                    type="button"
                    className="tool-call-imagegen-slot-action"
                    title={t("toolCall.imagegen.download")}
                    aria-label={t("toolCall.imagegen.download")}
                    onClick={(event) => {
                      event.stopPropagation();
                      downloadImageSrc(resolvedSrc).catch((error) => {
                        console.error("[imagegen] save image failed:", error);
                      });
                    }}
                  >
                    <Download size={12} aria-hidden="true" />
                  </button>
                </div>
              ) : null}
              {text ? (
                <ComfyProgressCaption text={text} index={index + 1} />
              ) : (
                <figcaption className="tool-call-imagegen-figure-caption">
                  <span className="tool-call-imagegen-figure-index">
                    {index + 1}
                  </span>
                  <span
                    className="tool-call-imagegen-figure-label"
                    title={
                      slot.kind === "image"
                        ? slot.promptLabel
                        : slot.kind === "error"
                          ? slot.message
                          : undefined
                    }
                  >
                    {slotLabel(slot)}
                  </span>
                  <span aria-hidden="true" />
                </figcaption>
              )}
            </figure>
          );
        })}
      </div>

      {/* 提示词与生效参数：图集此前完全没有这一块，只剩截断到 24 字的图注 */}
      <ImageGenPromptParams
        args={galleryRequestTags(entries)}
        effective={commonEffective}
        promptTexts={promptTexts}
        negatives={negativeLines}
        gallery
        showRequestTags
      />

      {calls.map((call) => {
        const numbers = slots.flatMap((slot, index) =>
          slot.callIndex === call.index ? ["#" + (index + 1)] : [],
        );
        if (
          call.run?.status === "running" ||
          call.parsed.type === "pending" ||
          call.parsed.type === "empty"
        )
          return null;
        return (
          <ImageGenHistoryPanel
            key={call.key}
            result={call.parsed}
            options={call.options}
            slotLabel={numbers.join(", ")}
            disabled={variantRunning}
            failed={call.run?.status === "failed" ? call.run.error : undefined}
            onRun={(version) => void runCall(call, version)}
          />
        );
      })}
      {lightboxElement}
    </div>
  );
};
