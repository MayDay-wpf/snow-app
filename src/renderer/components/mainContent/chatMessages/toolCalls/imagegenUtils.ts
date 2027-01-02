/**
 * imagegen 工具调用（imagegen-generate）的公共解析逻辑与画廊布局工具。
 *
 * 被 ImageGenToolCall（单个调用）与 ImageGenGallery（并行调用合并画廊）共用，
 * 避免两处重复实现 parse 逻辑与分档列数规则。
 */

/** 上游服务商不支持单次调用多图（n>1 / prompts 数组）时，多图场景完全由
 *  并行独立调用构成；本文件同时支撑两种数据形态的解析。 */

import {
  drawingJson,
  parseDrawingJson,
} from "../../../../../shared/drawingJson";
import {
  displaySeed,
  imageGenErrorMessage,
  isWorkflowHistory,
  readImageGenHistory,
  type ImageGenHistory,
} from "./imagegenHistory";
import { localImageProxyUrl } from "../../../../utils/imageProxyUrl";
import {
  IMAGE_DATA_PLACEHOLDER,
  stripInlineImageTags,
} from "../utils/inlineImages";

export type ParsedImageGenArgs = {
  prompt: string;
  /** 请求显式给出的负向提示词（ComfyUI 等按工作流出图的 provider 才会用）。 */
  negativePrompt?: string;
  /** 工作流专属参数（`cfg` / `steps` / 点号键等）：仅用于判断请求是否覆盖了模板值。 */
  params?: Record<string, unknown>;
  /** 执行模式：auto / sync / async */
  mode?: string;
  /** 逐请求不同提示词（一次调用生成多张不同设计稿）；提供时覆盖 n */
  prompts?: string[];
  model?: string;
  size?: string;
  quality?: string;
  outputFormat?: string;
  outputCompression?: number;
  n?: number;
  provider?: string;
  /** 请求自带约束时即使错误结果没有版本也要允许用户显式解除。 */
  hasVersionConstraint?: boolean;
  personGeneration?: string;
  webSearch?: boolean;
  stream?: boolean;
  inputFidelity?: string;
  background?: string;
  moderation?: string;
  seed?: number | string;
  thinkingLevel?: string;
  imageSearch?: boolean;
  images?: Array<{
    data: string;
    mimeType: string;
    /** 纯文本主模型场景下的磁盘相对路径引用（upload/...），渲染端仅作占位展示 */
    path?: string;
  }>;
  /** 逐请求独立参考图组（第 i 组对应第 i 个请求） */
  requestImages?: Array<
    Array<{
      data: string;
      mimeType: string;
      path?: string;
    }>
  >;
};

export type GeneratedImage = {
  data: string;
  mimeType: string;
  /** 落盘相对路径引用（image/ 图库或 upload/ 上传），经 img-proxy 读盘；优先于 data */
  path?: string;
};

/**
 * ComfyUI 生效参数摘要：后端从**注入后的工作流**读回，而不是回显请求参数。
 *
 * `seed` 可能由引擎随机生成、尺寸可能被模板锁定、锁定语义保留模板值 ——
 * 这些值前端无法自行推算，只能由后端提供。
 */
/** 实际写进提交图的工作流专属参数（从提交图读回，不是回显请求）。 */
export type AppliedWorkflowParam = {
  name: string;
  value: unknown;
  target?: string;
  description?: string;
};

/** 请求值与被提交值不一致的条目：只有不一致时才展示。 */
export type ImageParamDiff = {
  name: string;
  requested: unknown;
  effective: unknown;
  reason?: string;
};

/** 参考图对应的注入落点（`9.image` 这类点号路径）。 */
export type ReferenceSlot = { index: number; target?: string };

export type EffectiveImageParams = {
  stageValues?: ImageGenHistory["stageValues"];
  workflow?: string;
  prompt?: string;
  negative?: string;
  /**
   * seed：超过 JS Number 安全整数（2^53-1）时后端用十进制字符串传递，
   * 否则前端会把 9007199254740993 显示成 9007199254740992。
   * 旧后端的数字形式仍然兼容。
   */
  seed?: number | string;
  /** seed 来源：请求显式给出，或保留工作流模板值。 */
  seedSource?: "request" | "template";
  width?: number;
  height?: number;
  steps?: number;
  cfg?: number;
  /** `params` 里真正写进提交图的工作流专属参数。 */
  applied?: AppliedWorkflowParam[];
  /** 请求与提交不一致的条目。 */
  diff?: ImageParamDiff[];
  /** 参考图落点。 */
  referenceSlots?: ReferenceSlot[];
};

/** 参数值展示：长字符串/对象截断，避免详情区被整份 JSON 撑爆。 */
export const formatParamValue = (value: unknown, max = 160): string => {
  if (value === null || value === undefined) {
    return "—";
  }
  const text =
    typeof value === "string"
      ? value
      : typeof value === "number" || typeof value === "boolean"
        ? String(value)
        : (drawingJson(value) ?? String(value));
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

/** 生成图片的展示地址：落盘引用经 img-proxy 按需读盘，渲染进程不持有图片数据。 */
export const generatedImageSrc = (image: GeneratedImage): string =>
  image.path
    ? localImageProxyUrl(image.path)
    : `data:${image.mimeType};base64,${image.data}`;

/** 参考图展示地址：内联数据用 data URL，路径引用（upload/ 或绝对路径）经 img-proxy 读盘。 */
export const referenceImageSrc = (image: {
  data: string;
  mimeType: string;
  path?: string;
}): string =>
  image.data
    ? `data:${image.mimeType};base64,${image.data}`
    : image.path
      ? localImageProxyUrl(image.path)
      : "";

export type ParsedImageGenResult = {
  history?: ImageGenHistory;
} & ImageGenOutcome;

type ImageGenOutcome =
  | {
      type: "success";
      prompt: string;
      model: string;
      imageCount: number;
      images: GeneratedImage[];
      remoteUrls: string[];
      contentPreview: string;
      /** ComfyUI 等按工作流出图的 provider 才有：最终实际提交的参数。 */
      effectiveParams?: EffectiveImageParams;
    }
  | {
      type: "pending";
      taskId: string;
      prompt: string;
      message: string;
      contentPreview: string;
    }
  | { type: "error"; message: string }
  | { type: "raw"; text: string }
  | { type: "empty" };

/** 画廊统一展示项：本地图片（data / path）+ 远程 URL（经 img-proxy 代理展示）。 */
export type GalleryItem = {
  key: string;
  src: string;
  image?: GeneratedImage;
  remoteUrl?: string;
};

/** 灯箱目标：本地图片或远程 URL。 */
export type LightboxTarget =
  { kind: "image"; image: GeneratedImage } | { kind: "remote"; url: string };

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** 重跑只从完整请求读取，不把展示用字符串写回数字字段。 */
export const parseImageGenRequest = (
  argsJson: string,
): Record<string, unknown> => {
  const args = parseDrawingJson(argsJson, "imagegen");
  if (!isRecord(args))
    throw new Error("imagegen arguments must be a JSON object");
  return args;
};

/** 重跑路由与失败卡片必须使用相同的工作流判据。 */
export const isWorkflowRequest = (args: Record<string, unknown>): boolean =>
  (typeof args.provider === "string" &&
    args.provider.trim().toLowerCase() === "comfyui") ||
  "workflowChannelId" in args ||
  "workflowProfileId" in args ||
  "workflowHash" in args ||
  "executionHash" in args ||
  "profileRevision" in args;

/** 仅投影到 UI 的自由结构字段；差异明细等下游仍使用普通 JSON.stringify。 */
const displayParam = (value: unknown): unknown => {
  if (typeof value === "bigint") return String(value);
  if (Array.isArray(value)) return value.map(displayParam);
  if (isRecord(value)) return displayParams(value);
  return value;
};

const displayParams = (
  params: Record<string, unknown>,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(params).map(([key, value]) => [key, displayParam(value)]),
  );

export const parseImageGenArgs = (args: string): ParsedImageGenArgs | null => {
  try {
    const parsed = parseImageGenRequest(args);
    const workflow = isWorkflowRequest(parsed);
    const prompt = typeof parsed.prompt === "string" ? parsed.prompt : "";
    // 纯图处理工作流允许省略提示词；路由和版本信息仍可用于失败重试。
    if (!prompt.trim() && !workflow) return null;
    const result: ParsedImageGenArgs = { prompt };
    if (workflow) result.hasVersionConstraint = true;
    if (
      typeof parsed.negativePrompt === "string" &&
      parsed.negativePrompt.trim() !== ""
    ) {
      result.negativePrompt = parsed.negativePrompt;
    }
    if (isRecord(parsed.params) && Object.keys(parsed.params).length > 0) {
      // 这里仅供界面展示；复制和重跑使用完整请求。
      result.params = displayParams(parsed.params);
    }
    if (typeof parsed.mode === "string") {
      result.mode = parsed.mode;
    }
    if (typeof parsed.model === "string") {
      result.model = parsed.model;
    }
    if (typeof parsed.size === "string") {
      result.size = parsed.size;
    }
    if (typeof parsed.quality === "string") {
      result.quality = parsed.quality;
    }
    if (typeof parsed.outputFormat === "string") {
      result.outputFormat = parsed.outputFormat;
    }
    if (typeof parsed.n === "number") {
      result.n = parsed.n;
    }
    if (typeof parsed.outputCompression === "number") {
      result.outputCompression = parsed.outputCompression;
    }
    if (typeof parsed.provider === "string" && parsed.provider.trim() !== "") {
      result.provider = parsed.provider;
    }
    const seed = displaySeed(parsed.seed);
    if (seed !== undefined) result.seed = seed;
    if (typeof parsed.thinkingLevel === "string") {
      result.thinkingLevel = parsed.thinkingLevel;
    }
    if (typeof parsed.imageSearch === "boolean") {
      result.imageSearch = parsed.imageSearch;
    }
    if (
      typeof parsed.personGeneration === "string" &&
      parsed.personGeneration.trim() !== ""
    ) {
      result.personGeneration = parsed.personGeneration;
    }
    if (typeof parsed.webSearch === "boolean") {
      result.webSearch = parsed.webSearch;
    }
    if (typeof parsed.stream === "boolean") {
      result.stream = parsed.stream;
    }
    if (typeof parsed.inputFidelity === "string") {
      result.inputFidelity = parsed.inputFidelity;
    }
    if (typeof parsed.background === "string") {
      result.background = parsed.background;
    }
    if (typeof parsed.moderation === "string") {
      result.moderation = parsed.moderation;
    }
    if (Array.isArray(parsed.images)) {
      const images: Array<{
        data: string;
        mimeType: string;
        path?: string;
      }> = [];
      for (const item of parsed.images) {
        if (isRecord(item) && typeof item.mimeType === "string") {
          if (typeof item.data === "string" && item.data.trim() !== "") {
            // 内联 base64 参考图
            images.push({ data: item.data, mimeType: item.mimeType });
          } else if (typeof item.path === "string" && item.path.trim() !== "") {
            // 磁盘路径引用（绝对路径或 upload/ 相对路径，来自文本化消息的
            // [Reference image #N ...] 块），服务端已按此路径读取原图完成
            // 图生图；渲染端无法直接访问该路径，以占位图展示
            images.push({
              data: "",
              mimeType: item.mimeType,
              path: item.path.trim(),
            });
          }
        }
      }
      if (images.length > 0) {
        result.images = images;
      }
    }
    if (Array.isArray(parsed.prompts)) {
      const prompts: string[] = [];
      for (const item of parsed.prompts) {
        if (typeof item === "string" && item.trim() !== "") {
          prompts.push(item.trim());
        }
      }
      if (prompts.length > 0) {
        result.prompts = prompts;
      }
    }
    if (Array.isArray(parsed.requestImages)) {
      const requestImages: NonNullable<ParsedImageGenArgs["requestImages"]> =
        [];
      for (const group of parsed.requestImages) {
        if (!Array.isArray(group)) {
          continue;
        }
        const groupItems: NonNullable<
          NonNullable<ParsedImageGenArgs["requestImages"]>[number]
        > = [];
        for (const item of group) {
          if (isRecord(item) && typeof item.mimeType === "string") {
            if (typeof item.data === "string" && item.data.trim() !== "") {
              groupItems.push({ data: item.data, mimeType: item.mimeType });
            } else if (
              typeof item.path === "string" &&
              item.path.trim() !== ""
            ) {
              groupItems.push({
                data: "",
                mimeType: item.mimeType,
                path: item.path.trim(),
              });
            }
          }
        }
        if (groupItems.length > 0) {
          requestImages.push(groupItems);
        }
      }
      if (requestImages.length > 0) {
        result.requestImages = requestImages;
      }
    }
    return result;
  } catch {
    return null;
  }
};

/** 解析后端返回的生效参数摘要；没有有效字段时返回 undefined（不伪造默认值）。 */
const parseEffectiveParams = (
  receipt: Record<string, unknown>,
  stages?: ImageGenHistory["stageValues"],
): EffectiveImageParams | undefined => {
  // 原生终态将明细与 effectiveParams 并列；旧嵌套记录仍可展示。
  const nested = isRecord(receipt.effectiveParams)
    ? receipt.effectiveParams
    : {};
  const raw: Record<string, unknown> = {
    ...nested,
    applied: Array.isArray(receipt.appliedParams)
      ? receipt.appliedParams
      : nested.applied,
    diff: Array.isArray(receipt.paramDiff) ? receipt.paramDiff : nested.diff,
    referenceSlots: Array.isArray(receipt.referenceSlots)
      ? receipt.referenceSlots
      : nested.referenceSlots,
  };
  const parsed: EffectiveImageParams = {};
  if (typeof raw.workflow === "string" && raw.workflow.trim() !== "") {
    parsed.workflow = raw.workflow;
  }
  if (typeof raw.prompt === "string") {
    parsed.prompt = raw.prompt;
  }
  if (typeof raw.negative === "string") {
    parsed.negative = raw.negative;
  }
  const seed = displaySeed(raw.seed, true);
  if (seed !== undefined) parsed.seed = seed;
  if (typeof raw.width === "number") {
    parsed.width = raw.width;
  }
  if (typeof raw.height === "number") {
    parsed.height = raw.height;
  }
  if (typeof raw.steps === "number") {
    parsed.steps = raw.steps;
  }
  if (typeof raw.cfg === "number") {
    parsed.cfg = raw.cfg;
  }
  if (
    seed !== undefined &&
    (raw.seedSource === "request" || raw.seedSource === "template")
  ) {
    parsed.seedSource = raw.seedSource;
  }
  if (Array.isArray(raw.applied)) {
    const applied: AppliedWorkflowParam[] = [];
    for (const item of raw.applied) {
      if (
        isRecord(item) &&
        typeof item.name === "string" &&
        item.name.trim() !== ""
      ) {
        applied.push({
          name: item.name,
          value: displayParam(item.value),
          target: typeof item.target === "string" ? item.target : undefined,
          description:
            typeof item.description === "string" &&
            item.description.trim() !== ""
              ? item.description
              : undefined,
        });
      }
    }
    if (applied.length > 0) {
      parsed.applied = applied;
    }
  }
  if (Array.isArray(raw.diff)) {
    const diff: ImageParamDiff[] = [];
    for (const item of raw.diff) {
      if (
        isRecord(item) &&
        typeof item.name === "string" &&
        item.name.trim() !== ""
      ) {
        diff.push({
          name: item.name,
          requested: displayParam(item.requested),
          effective: displayParam(item.effective),
          reason: typeof item.reason === "string" ? item.reason : undefined,
        });
      }
    }
    if (diff.length > 0) {
      parsed.diff = diff;
    }
  }
  if (Array.isArray(raw.referenceSlots)) {
    const slots: ReferenceSlot[] = [];
    for (const item of raw.referenceSlots) {
      if (isRecord(item) && typeof item.index === "number") {
        slots.push({
          index: item.index,
          target: typeof item.target === "string" ? item.target : undefined,
        });
      }
    }
    if (slots.length > 0) {
      parsed.referenceSlots = slots;
    }
  }
  // 多阶段回执优先于旧的首阶段标量。保留标记，让图注也不会回退到请求值。
  if (stages) {
    parsed.stageValues = stages;
    if (stages.seed || stages.noise_seed) {
      delete parsed.seed;
      delete parsed.seedSource;
    }
    if (stages.steps) delete parsed.steps;
    if (stages.cfg) delete parsed.cfg;
    if (stages.width || stages.height || stages.size) {
      delete parsed.width;
      delete parsed.height;
    }
    if (stages.prompt) delete parsed.prompt;
    if (stages.negative) delete parsed.negative;
  }
  return Object.keys(parsed).length > 0 ? parsed : undefined;
};

export const parseImageGenResult = (
  result: string | undefined,
): ParsedImageGenResult => {
  if (!result) {
    return { type: "empty" };
  }

  // 交给模型的格式化结果形如 "{JSON}\n@@image:...@@\n..."（标签值为 data URL
  // 或落盘路径），直接 JSON.parse 会失败 → 走 raw 兜底把 JSON + base64 当文本
  // 展示（表现为生图结果区域渲染出大量乱码/重复字符）。先提取并剥离标签。
  const { text: stripped, values: inlineValues } = stripInlineImageTags(result);

  try {
    const parsed = parseDrawingJson(stripped, "imagegen");
    if (!isRecord(parsed)) {
      return { type: "raw", text: result };
    }
    const history = readImageGenHistory(parsed);
    const error = imageGenErrorMessage(parsed);
    if (error !== undefined) return { type: "error", message: error, history };
    if (parsed.status === "pending" && typeof parsed.taskId === "string") {
      return {
        type: "pending",
        history,
        taskId: parsed.taskId,
        prompt: typeof parsed.prompt === "string" ? parsed.prompt : "",
        message: typeof parsed.message === "string" ? parsed.message : "",
        contentPreview:
          typeof parsed.contentPreview === "string"
            ? parsed.contentPreview
            : "",
      };
    }

    const images: GeneratedImage[] = [];
    const remoteUrls: string[] = [];

    if (Array.isArray(parsed.content)) {
      let inlineIndex = 0;
      for (const block of parsed.content) {
        if (
          isRecord(block) &&
          block.type === "image" &&
          typeof block.mimeType === "string"
        ) {
          const mimeType = block.mimeType;
          const data = typeof block.data === "string" ? block.data : "";
          const isPlaceholder = data === "" || data === IMAGE_DATA_PLACEHOLDER;
          // 存储时 data 换成占位符，真实图片按序在内联标签里（data URL 或落盘路径）
          const inlineValue = isPlaceholder
            ? inlineValues[inlineIndex]
            : undefined;
          inlineIndex += 1;
          const blockPath =
            typeof block.path === "string" ? block.path.trim() : "";
          if (inlineValue?.startsWith("data:")) {
            const comma = inlineValue.indexOf(",");
            const inline = comma > 0 ? inlineValue.slice(comma + 1) : "";
            if (inline) images.push({ data: inline, mimeType });
          } else if (inlineValue || (isPlaceholder && blockPath)) {
            // 落盘引用（image/ 图库、upload/ 上传）：渲染时经 img-proxy 读盘
            images.push({
              data: "",
              mimeType,
              path: inlineValue ?? blockPath,
            });
          } else if (!isPlaceholder && data.trim()) {
            // 无附件的占位符不是可用图片，不能进入图集变体。
            images.push({ data, mimeType });
          }
        }
      }
    }

    if (Array.isArray(parsed.remoteUrls)) {
      for (const url of parsed.remoteUrls) {
        if (typeof url === "string" && url.trim() !== "") {
          remoteUrls.push(url);
        }
      }
    }

    if (images.length === 0 && remoteUrls.length === 0) {
      return { type: "raw", text: result, history };
    }

    return {
      type: "success",
      history,
      prompt: typeof parsed.prompt === "string" ? parsed.prompt : "",
      model: typeof parsed.model === "string" ? parsed.model : "",
      imageCount:
        typeof parsed.imageCount === "number"
          ? parsed.imageCount
          : images.length + remoteUrls.length,
      images,
      remoteUrls,
      contentPreview:
        typeof parsed.contentPreview === "string" ? parsed.contentPreview : "",
      effectiveParams: parseEffectiveParams(parsed, history?.stageValues),
    };
  } catch {
    return { type: "raw", text: result };
  }
};

export const truncateLabel = (value: string, max: number): string =>
  value.length > max ? `${value.slice(0, max)}...` : value;

// ---------------------------------------------------------------------------
// 提示词区（正向 / 负向）
// ---------------------------------------------------------------------------

/** 提示词来源：请求显式给出，或沿用了工作流模板值。 */
export type PromptSource = "request" | "template";

export type ResolvedPromptLine = { text: string; source: PromptSource };

/**
 * 负向提示词判定：生效值优先（引擎从提交图读回），其次请求参数。
 *
 * - 生效值与请求值一致 → 请求给的；
 * - 生效值存在但与请求值不同 → 模板值（请求没覆盖，或覆盖后被工作流改写）；
 * - 没有生效值（非工作流 provider）→ 退化为请求值。
 *
 * 没有负向词时返回 null，调用方不渲染该行（不伪造「空」占位）。
 */
export const resolveNegativePrompt = (
  effective: EffectiveImageParams | undefined,
  args: ParsedImageGenArgs | null,
): ResolvedPromptLine | null => {
  const fromEffective =
    typeof effective?.negative === "string" ? effective.negative.trim() : "";
  const fromRequest =
    typeof args?.negativePrompt === "string" ? args.negativePrompt.trim() : "";
  if (fromEffective) {
    return {
      text: fromEffective,
      source:
        fromRequest && fromRequest === fromEffective ? "request" : "template",
    };
  }
  if (fromRequest) {
    return { text: fromRequest, source: "request" };
  }
  return null;
};

/** 正向提示词来源：工作流模式且请求未给 prompt 覆盖时为模板值。 */
export const resolvePromptSource = (
  effective: EffectiveImageParams | undefined,
  args: ParsedImageGenArgs | null,
): PromptSource | null => {
  const fromEffective =
    typeof effective?.prompt === "string" ? effective.prompt.trim() : "";
  if (!fromEffective) {
    return null;
  }
  const fromRequest = args?.prompt?.trim() ?? "";
  return fromRequest && fromRequest === fromEffective ? "request" : "template";
};

// ---------------------------------------------------------------------------
// 工作流展示名
// ---------------------------------------------------------------------------

/**
 * 工作流展示名：去掉目录与 `.json` / `.api.json` 后缀，只留可读的模型名。
 *
 * 消息流里摊一整条绝对路径（`C:\Users\...\comfyui-workflows\anima-t2i.api.json`）
 * 既占宽又无信息量；完整路径改由 title 承载，需要时悬停可见。
 */
export const workflowFileLabel = (workflow: string): string => {
  const normalized = workflow.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1) || workflow;
  return base.replace(/\.(api\.)?json$/i, "") || base;
};

// ---------------------------------------------------------------------------
// 并行图集：逐格差异参数
// ---------------------------------------------------------------------------

/** 图集图注可对比的参数（顺序即展示顺序，保持稳定）。 */
export type GallerySlotParamName = "seed" | "cfg" | "steps" | "size";

export type GallerySlotInput = {
  seed?: number | string;
  cfg?: number;
  steps?: number;
  size?: string;
};

export type GallerySlotParam = { name: GallerySlotParamName; value: string };

/** 验证过的变体种子上限：与 `Math.floor(Math.random() * 2_147_483_647)` 同域。 */
export const VARIANT_SEED_MAX = 2_147_483_647;

/** 变体种子：注入随机数源便于断言（默认 Math.random）。 */
export const randomVariantSeed = (random: () => number = Math.random): number =>
  Math.floor(random() * VARIANT_SEED_MAX);

/**
 * 变体参数：在原参数上覆盖 seed。
 *
 * 只替换 seed 一个字段 —— 尺寸 / 参考图 / 提示词全部沿用原请求，
 * 这样「生成变体」得到的才是同一次意图的另一个采样，而不是新请求。
 */
export const withVariantSeed = (argsJson: string, seed: number): string =>
  drawingJson({ ...parseImageGenRequest(argsJson), seed });

type LibraryResolver = (path: string) => Promise<string | null>;

/** 不信任历史回执中的绝对路径；图库 API 在原生层校验真实路径位于图库内。 */
const referenceInput = async (
  image: GeneratedImage,
  resolve?: LibraryResolver,
) => {
  if (!image.path) {
    if (!image.data || image.data === IMAGE_DATA_PLACEHOLDER)
      throw new Error("Missing reference image");
    return { data: image.data, mimeType: image.mimeType };
  }
  const path = image.path;
  if (
    !/^(image|upload)\/[\w.-]+(?:\/[\w.-]+)*\.(png|jpe?g|gif|webp|bmp)$/i.test(
      path,
    ) ||
    path.includes("..") ||
    path.includes("/./")
  ) {
    throw new Error("Invalid reference image path");
  }
  if (path.startsWith("upload/")) return { path, mimeType: image.mimeType };
  if (!path.startsWith("image/") || !resolve)
    throw new Error("Invalid library reference");
  const url = await resolve(path);
  const prefix = url?.match(
    /^data:image\/(?:png|jpeg|webp|gif|bmp);base64,/i,
  )?.[0];
  if (!url || !prefix) throw new Error("Cannot read library image");
  const data = url.slice(prefix.length);
  // 图库 API 按扩展名标记 MIME，提交前仍按文件头确认类型。
  if (
    !data ||
    data.length > 20 * 1024 * 1024 ||
    data.length % 4 ||
    /[^A-Za-z0-9+/=]/.test(data)
  )
    throw new Error("Invalid library image data or size");
  const header = atob(data.slice(0, 16));
  let mimeType: string;
  if (header.startsWith("\x89PNG\r\n\x1a\n")) mimeType = "image/png";
  else if (header.startsWith("\xff\xd8\xff")) mimeType = "image/jpeg";
  else if (/^GIF8[79]a/.test(header)) mimeType = "image/gif";
  else if (header.startsWith("RIFF") && header.slice(8, 12) === "WEBP")
    mimeType = "image/webp";
  else if (header.startsWith("BM")) mimeType = "image/bmp";
  else throw new Error("Unrecognized library image format");
  return { data, mimeType };
};

/** 单图编辑器不能为多槽工作流猜测底图，也不能丢弃其余输入。按原始数组判断，
 * 不能使用已经滤掉占位符的展示数据。云端 markup 的标注层不算工作流输入槽。 */
export const canReplaceReference = (
  args: Record<string, unknown>,
  result?: ParsedImageGenResult,
): boolean => {
  if (result && result.type !== "success") return false;
  const history = result?.history;
  if (history?.inputImageCount !== undefined && history.inputImageCount !== 1)
    return false;
  const slots = result?.effectiveParams?.referenceSlots;
  if (slots && slots.length > 1) return false;
  const workflow =
    isWorkflowHistory(history) || isWorkflowRequest(args) || !!slots;
  const maxImages = !workflow && args.markup === true ? 2 : 1;
  if (Array.isArray(args.images) && args.images.length > maxImages)
    return false;
  if (Array.isArray(args.requestImages)) {
    if (workflow && args.requestImages.length > 1) return false;
    if (
      args.requestImages.some(
        (group) => !Array.isArray(group) || group.length > maxImages,
      )
    )
      return false;
  }
  return true;
};

/** 换底图时不沿用前一张的蒙版、标注层、分组或仅文生图可用的输出选项。 */
export const withReferenceImage = async (
  argsJson: string,
  image: GeneratedImage,
  prompt: string,
  resolve?: LibraryResolver,
  result?: ParsedImageGenResult,
): Promise<string> => {
  const args = parseImageGenRequest(argsJson);
  if (!canReplaceReference(args, result))
    throw new Error("Reference replacement requires a single image input");
  const reference = await referenceInput(image, resolve);
  if (args.outputFormat === "svg" || args.outputFormat === "gif")
    delete args.outputFormat;
  return drawingJson({
    ...args,
    prompt: prompt.trim() || args.prompt || "",
    images: [reference],
    mask: undefined,
    markup: undefined,
    inputFidelity: undefined,
    frameCount: undefined,
    frameDurationMs: undefined,
    requestImages: undefined,
    n: 1,
    prompts: undefined,
  });
};

/** 图集复制使用各格当前请求；坏记录仍按原文复制，不影响其余格。 */
export const galleryArgsText = (
  calls: readonly { argsJson: string }[],
): string => {
  const list = calls.map(({ argsJson }) => {
    try {
      return parseDrawingJson(argsJson, "imagegen");
    } catch {
      return argsJson;
    }
  });
  return drawingJson(list, 2);
};

// 忽略对象键顺序，但保留参数值中数组的顺序。比较完整明细，不用截断后的展示文案。
const diffKey = (item: ImageParamDiff): string =>
  JSON.stringify(item, (_key, value: unknown) =>
    isRecord(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  );

/** 只有所有格子的差异清单相同才展示；缺少生效回执的格子也必须参与判断。 */
export const galleryCommonDiff = (
  entries: readonly { effective?: EffectiveImageParams }[],
): ImageParamDiff[] | undefined => {
  const first = entries[0]?.effective?.diff;
  if (!first?.length) return undefined;
  // 各格旧摘要可能同为首阶段值，不能因此把它当作所有阶段的共同差异。
  if (
    entries.some(({ effective }) =>
      first.some((item) => effective?.stageValues?.[item.name]),
    )
  )
    return undefined;
  const ordered = first
    .map((item) => ({ item, key: diffKey(item) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const { effective } of entries.slice(1)) {
    if (effective?.diff?.length !== ordered.length) return undefined;
    const keys = effective.diff.map(diffKey).sort();
    if (keys.some((key, i) => key !== ordered[i].key)) return undefined;
  }
  return ordered.map(({ item }) => item);
};

/** 图集请求标签只取每格相同的标量，不把首格的渠道、模型或尺寸当作整批参数。 */
export const galleryRequestTags = (
  entries: readonly {
    args: ParsedImageGenArgs | null;
    effective?: EffectiveImageParams;
  }[],
): ParsedImageGenArgs | null => {
  const first = entries[0]?.args;
  if (!first) return null;
  const tags = Object.entries(first).filter(
    ([key, value]) =>
      key !== "prompt" &&
      key !== "seed" &&
      typeof value !== "object" &&
      entries.every(
        ({ args, effective }) =>
          args?.[key as keyof ParsedImageGenArgs] === value &&
          (key !== "size" || gallerySlotParams(args, effective).size === value),
      ),
  );
  return { prompt: "", ...Object.fromEntries(tags) };
};

/** 与逐格图注使用同一取值顺序；云端回执可没有 effectiveParams。 */
export const galleryCommonSeed = (
  entries: readonly {
    args: ParsedImageGenArgs | null;
    effective?: EffectiveImageParams;
  }[],
): Pick<EffectiveImageParams, "seed" | "seedSource"> | undefined => {
  if (!entries.length) return undefined;
  const { args, effective } = entries[0];
  const seed = gallerySlotParams(args, effective).seed;
  if (
    seed === undefined ||
    !entries.every(
      (item) =>
        String(gallerySlotParams(item.args, item.effective).seed) ===
        String(seed),
    )
  )
    return undefined;
  const source = effective?.seedSource;
  return source &&
    entries.every((item) => item.effective?.seedSource === source)
    ? { seed, seedSource: source }
    : { seed };
};

/** 从一次调用的请求参数与生效参数里抽出图注要对比的字段（生效值优先）。 */
export const gallerySlotParams = (
  args: ParsedImageGenArgs | null,
  effective?: EffectiveImageParams,
): GallerySlotInput => {
  const paramNumber = (key: string): number | undefined => {
    const value = args?.params?.[key];
    return typeof value === "number" ? value : undefined;
  };
  const stages = effective?.stageValues;
  return {
    seed:
      stages?.seed || stages?.noise_seed
        ? undefined
        : (effective?.seed ?? args?.seed),
    cfg: stages?.cfg ? undefined : (effective?.cfg ?? paramNumber("cfg")),
    steps: stages?.steps
      ? undefined
      : (effective?.steps ?? paramNumber("steps")),
    size:
      stages?.width || stages?.height || stages?.size
        ? undefined
        : effective?.width !== undefined && effective?.height !== undefined
          ? `${effective.width}×${effective.height}`
          : args?.size,
  };
};

/**
 * 图集逐格差异参数：只有多格之间取值不同的项才返回。
 *
 * 单格图注只有一行空间，重复展示「两个格子都一样」的参数毫无意义；
 * 一致的项交给工具栏的统计行，图注只承担「这一张和别张不一样在哪」。
 */
export const galleryVaryingParams = (
  slots: GallerySlotInput[],
): GallerySlotParam[][] => {
  const names: GallerySlotParamName[] = ["seed", "cfg", "steps", "size"];
  const keyOf = (slot: GallerySlotInput, name: GallerySlotParamName): string =>
    slot[name] === undefined ? "\u0000" : String(slot[name]);
  const differing = names.filter((name) => {
    const values = new Set(slots.map((slot) => keyOf(slot, name)));
    return values.size > 1;
  });
  return slots.map((slot) =>
    differing
      .filter((name) => slot[name] !== undefined)
      .map((name) => ({ name, value: String(slot[name]) })),
  );
};

/**
 * 图集共同参数：所有格子取值一致且已定义的项。
 *
 * 与 `galleryVaryingParams` 互补 —— 一致的项提到工具栏统一展示一次，
 * 差异项落到各自图注，避免同一组参数在页面上出现两遍。
 */
export const galleryCommonParams = (
  slots: GallerySlotInput[],
): GallerySlotParam[] => {
  if (slots.length === 0) {
    return [];
  }
  const names: GallerySlotParamName[] = ["seed", "cfg", "steps", "size"];
  const result: GallerySlotParam[] = [];
  for (const name of names) {
    const first = slots[0][name];
    if (first === undefined) {
      continue;
    }
    const value = String(first);
    if (
      slots.every(
        (slot) => slot[name] !== undefined && String(slot[name]) === value,
      )
    ) {
      result.push({ name, value });
    }
  }
  return result;
};

// ---------------------------------------------------------------------------
// 失败原因分类与国际化
//
// 后端（Rust）生成的错误消息是英文自由文本（含上游 API message 与修复
// 建议），无法整体翻译。这里按关键词将错误归类为有限的本地化类别，
// UI 层展示「本地化标题 + 原始英文详情（小字）」，既看懂原因又不丢细节。
// ---------------------------------------------------------------------------

export type ImageGenErrorKind =
  | "comfyConnection"
  | "comfyRequestTimeout"
  | "comfyLost"
  | "comfyHistory"
  | "comfyTimeout"
  | "comfyDownload"
  | "timeout"
  | "auth"
  | "rateLimit"
  | "contentFiltered"
  | "server"
  | "network"
  | "noModel"
  | "modelNotFound"
  | "modelUnsupported"
  | "missingPrompt"
  | "sizeInvalid"
  | "invalidParams"
  | "inputTooLarge"
  | "fallback";

export type ClassifiedImageGenError = {
  kind: ImageGenErrorKind;
  /** 原始英文错误消息（后端完整输出，保留细节与修复建议） */
  detail: string;
};

/** 错误分类规则：按顺序匹配，先精确后通用。 */
const ERROR_CLASSIFIERS: Array<{
  kind: ImageGenErrorKind;
  test: (lower: string) => boolean;
}> = [
  {
    kind: "timeout",
    test: (m) =>
      m.includes("timed out") ||
      m.includes("timeout") ||
      m.includes("deadline exceeded") ||
      m.includes("took too long"),
  },
  {
    kind: "auth",
    test: (m) =>
      m.includes("401") ||
      m.includes("403") ||
      m.includes("unauthorized") ||
      m.includes("authentication") ||
      m.includes("invalid api key") ||
      m.includes("api key") ||
      m.includes("permission denied") ||
      m.includes("forbidden"),
  },
  {
    // 参考图/文件超限：必须先于 rateLimit（"exceeded" 通用词会误伤）。
    kind: "inputTooLarge",
    test: (m) =>
      m.includes("too large") ||
      m.includes("exceeds the maximum") ||
      m.includes("exceeds the size limit") ||
      m.includes("exceeds the limit") ||
      m.includes("larger than") ||
      m.includes("too many images") ||
      m.includes("maximum number of images"),
  },
  {
    kind: "rateLimit",
    test: (m) =>
      m.includes("429") ||
      m.includes("rate limit") ||
      m.includes("too many requests") ||
      m.includes("quota") ||
      m.includes("insufficient") ||
      m.includes("exceeded"),
  },
  {
    // 内容被服务商安全/审核策略拒绝。
    kind: "contentFiltered",
    test: (m) =>
      m.includes("content filter") ||
      m.includes("safety") ||
      m.includes("policy") ||
      m.includes("blocked") ||
      m.includes("filtered") ||
      m.includes("not allowed") ||
      m.includes("refused") ||
      m.includes("violates") ||
      m.includes("violation") ||
      m.includes("moderation") ||
      m.includes("flagged"),
  },
  {
    kind: "server",
    test: (m) =>
      m.includes("500") ||
      m.includes("502") ||
      m.includes("503") ||
      m.includes("504") ||
      m.includes("internal server") ||
      m.includes("server error") ||
      m.includes("service unavailable") ||
      m.includes("bad gateway"),
  },
  {
    kind: "network",
    test: (m) =>
      m.includes("connection") ||
      m.includes("connect ") ||
      m.includes("dns") ||
      m.includes("reqwest") ||
      m.includes("tls") ||
      m.includes("ssl") ||
      m.includes("certificate") ||
      m.includes("reset by peer") ||
      m.includes("unexpected eof") ||
      m.includes("failed to create http client"),
  },
  {
    kind: "noModel",
    test: (m) =>
      m.includes("no image model configured") ||
      m.includes("no model configured") ||
      m.includes("model is required"),
  },
  {
    kind: "modelNotFound",
    test: (m) =>
      m.includes("model not found") ||
      m.includes("unknown model") ||
      m.includes("model does not exist") ||
      m.includes("model doesn't exist") ||
      m.includes("model not available") ||
      m.includes("model not supported") ||
      m.includes("invalid model") ||
      m.includes("no model named") ||
      m.includes("404 not found"),
  },
  {
    kind: "modelUnsupported",
    test: (m) =>
      (m.includes("does not support image") ||
        m.includes("does not support image-to-image") ||
        m.includes("image input") ||
        m.includes("multimodal")) &&
      (m.includes("not supported") || m.includes("does not support")),
  },
  {
    kind: "missingPrompt",
    test: (m) =>
      m.includes("prompt is required") || m.includes("missing prompt"),
  },
  {
    kind: "sizeInvalid",
    test: (m) =>
      (m.includes("size") || m.includes("aspect ratio")) &&
      (m.includes("invalid") ||
        m.includes("not supported") ||
        m.includes("unsupported")),
  },
  {
    kind: "invalidParams",
    test: (m) =>
      m.includes("400") ||
      m.includes("bad request") ||
      m.includes("invalid argument") ||
      m.includes("invalid parameter") ||
      m.includes("invalid parameters") ||
      m.includes("invalid value") ||
      m.includes("invalid input") ||
      m.includes("invalid request") ||
      m.includes("must be a valid") ||
      m.includes("is required") ||
      m.includes("unsupported parameter") ||
      m.includes("unknown parameter"),
  },
];

// 只认本地回执首句，不能根据云端自由文本中的 timeout、history 或 /view 推断。
const COMFY_ERRORS = new Map<string, ImageGenErrorKind>([
  ["[ComfyUI] Connection failed", "comfyConnection"],
  ["[ComfyUI] HTTP request timed out", "comfyRequestTimeout"],
  ["[ComfyUI] Task lost", "comfyLost"],
  ["[ComfyUI] History unavailable", "comfyHistory"],
  ["[ComfyUI] Generation timed out", "comfyTimeout"],
  ["[ComfyUI] Image download failed", "comfyDownload"],
]);

/** 将后端英文错误消息归类为本地化类别。 */
export const classifyImageGenError = (
  message: string,
): ClassifiedImageGenError => {
  const kind = COMFY_ERRORS.get(message.split(".", 1)[0]);
  if (kind) return { kind, detail: "" };
  const lower = message.toLowerCase();
  for (const rule of ERROR_CLASSIFIERS) {
    if (rule.test(lower)) {
      return { kind: rule.kind, detail: message };
    }
  }
  return { kind: "fallback", detail: message };
};

/** 本地化标题对应的 i18n key（配合 t() 使用）。 */
export const imageGenErrorTitleKey = (kind: ImageGenErrorKind): string =>
  `toolCall.imagegen.error.${kind}`;

/** 图集和重试错误不展示内部回执标识；其它渠道保持原文。 */
export function imageGenFailureText(
  message: string,
  t: (key: string) => string,
) {
  const kind = COMFY_ERRORS.get(message.split(".", 1)[0]);
  return kind
    ? `${t(imageGenErrorTitleKey(kind))} · ${t(`rightPanel.aiDrawing.errorHint.${kind}`)}`
    : message;
}

/** 宽高比超过该阈值视为超宽（通栏展示），低于该阈值视为超窄（限高展示） */
export const IMG_WIDE_RATIO = 1.6;
export const IMG_TALL_RATIO = 0.7;

/**
 * 并行图片分档列数（2-8 张全覆盖，宽容器 ≥640px 时生效）：
 *
 *   2 张 → 2 列一行（对比大图）
 *   3 张 → 3 列一行
 *   4 张 → 4 列一行（最常见场景，一行占满）
 *   5 张 → 3 列两行（3+2，尾行不孤，每张比 5 列一行更大）
 *   6 张 → 3 列两行（3+3 完美矩形）
 *   7 张 → 4 列两行（4+3，比 3 列两行（3+4）尾行更长更稳）
 *   8 张 → 4 列两行（4+4 完美矩形）
 *
 * 窄容器（<640px）由 ImageGenGallery 的容器查询自动降列
 * （3 列 → 2 列 → 1 列），避免小窗口下每格过窄。
 */
export const columnsForCount = (count: number): number => {
  if (count <= 4) return count;
  if (count <= 6) return 3;
  return 4;
};
