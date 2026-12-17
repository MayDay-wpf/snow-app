/**
 * 图像生成设置面板的纯辅助逻辑（无 React 依赖，便于复用与推理）。
 *
 * 从 `ImageGenSettingsPanel.tsx` 抽出：能力库填充 / 主模型索引解析 /
 * 生图模型筛选与能力标签推断。这些函数全部是纯函数，集中在本模块可让
 * 面板组件专注于交互与渲染。
 */

import type { Model } from "../../../../preload";
import type {
  ImageGenChannelValue,
  ImageGenModelItem,
  ImageGenProvider,
} from "./types";
import { resolveModelCapability } from "./modelCapabilities";

/**
 * 规范化渠道的多模型列表：`models` 空时把渠道顶层字段合成为一条模型项。
 *
 * 旧数据（单模型时代）只有顶层 `model`/`defaultSize` 等字段，没有 `models`
 * 数组。打开编辑器、更新模型项、保存前校验都必须看到同一份列表，
 * 否则会出现「界面显示一条、写盘写另一条」的分裂。
 */
export const normalizeModelList = (
  channel: ImageGenChannelValue,
): ImageGenModelItem[] => {
  if (channel.models && channel.models.length > 0) {
    return channel.models;
  }
  return [
    {
      id: "default",
      model: channel.model,
      defaultSize: channel.defaultSize,
      defaultQuality: channel.defaultQuality,
      supportedRatios: channel.supportedRatios,
      supportedResolutions: channel.supportedResolutions,
      supportedThinking: channel.supportedThinking,
      supportedQualities: channel.supportedQualities,
      customPrompt: channel.customPrompt,
      enabled: true,
    },
  ];
};

/** gpt-image-2 / 2.5 系（含兼容中转）支持任意分辨率判定。 */
export const supportsArbitraryOpenAISize = (modelId: string): boolean => {
  const id = modelId.toLowerCase();
  return (
    id.includes("gpt-image-2") ||
    id.includes("gpt-image-2.5") ||
    id.includes("image-2.5")
  );
};

/** 查询某 OpenAI 模型的标准能力（配置库优先，未收录模型使用宽松全集）。 */
export const openaiStandardCaps = (modelId: string) => {
  const cap = resolveModelCapability(modelId);
  if (cap?.supportedQualities) {
    const rawTokens = cap.supportedQualities
      .split(/[,\s;/]+/)
      .map((token: string) => token.trim().toLowerCase())
      .filter(Boolean);
    return {
      sizes: ["1024x1024", "1536x1024", "1024x1536"],
      quality: ["", ...new Set(rawTokens)],
    };
  }
  // 未在能力库显式声明质量的模型：默认开放标准质量选项（含高画质档位）
  return {
    sizes: ["1024x1024", "1536x1024", "1024x1536"],
    quality: ["", "low", "medium", "high", "xhigh", "max"],
  };
};

/**
 * 解析主模型在列表中的索引：按模型 ID（忽略大小写）精确匹配，
 * 未命中（主模型为空或指向不存在的 ID）时回退首个**可用**模型
 * （启用且模型 ID 非空），全部不可用时回退 0。
 *
 * 单一入口保证「默认主模型」标记唯一——即使历史脏数据里存在两个
 * 同 ID 模型项，也只有第一个会被标记为主模型。回退必须是可用项：
 * 否则用户刚禁用的模型仍会显示成默认，与执行侧的主模型回退不一致。
 */
export const resolvePrimaryIndex = (
  list: ImageGenModelItem[],
  primaryModel: string,
): number => {
  const primary = primaryModel.trim().toLowerCase();
  if (primary) {
    const index = list.findIndex(
      (item) => item.model.trim().toLowerCase() === primary,
    );
    if (index >= 0) {
      return index;
    }
  }
  const usable = list.findIndex(
    (item) => item.enabled !== false && item.model.trim() !== "",
  );
  return usable >= 0 ? usable : 0;
};

/**
 * 属于「模型能力」的字段：用于判定模型项是否仍处于「未定制」状态，
 * 从而决定改模型 ID 时是否可以用内置能力库覆盖。
 */
export const CAPABILITY_FIELDS = [
  "defaultSize",
  "defaultQuality",
  "supportedRatios",
  "supportedResolutions",
  "supportedThinking",
  "supportedQualities",
] as const satisfies readonly (keyof ImageGenModelItem)[];

/**
 * 用内置能力库填充模型项的能力字段（默认尺寸/质量/思考强度/支持范围）。
 *
 * 覆盖策略（满足「选择模型 ID 后自动填充，用户手改后不再覆盖」，且必须是
 * 纯函数——组件运行在 React.StrictMode 下，updater 会被双调用）：
 * - 新模型 ID 不在能力库中 → 原样返回；
 * - 任一能力字段既非空、又与「上一个模型的能力值」不同 → 视为用户已定制，
 *   原样返回（不覆盖手改内容）；
 * - 其余情况（全空，或仍等于上一个模型的能力快照）→ 按新模型能力覆盖。
 */
export const applyCapability = (
  item: ImageGenModelItem,
  previousModel: string,
): ImageGenModelItem => {
  const next = resolveModelCapability(item.model);
  if (!next) {
    return item;
  }
  const previous = resolveModelCapability(previousModel);
  const untouched = CAPABILITY_FIELDS.every((field) => {
    const current = ((item[field] as string | undefined) ?? "").trim();
    if (current === "") {
      return true;
    }
    const previousValue = (
      (previous?.[field] as string | undefined) ?? ""
    ).trim();
    return previousValue !== "" && current === previousValue;
  });
  if (!untouched) {
    return item;
  }
  return {
    ...item,
    defaultSize: next.defaultSize,
    defaultQuality: next.defaultQuality,
    supportedRatios: next.supportedRatios,
    supportedResolutions: next.supportedResolutions,
    supportedThinking: next.supportedThinking,
    supportedQualities: next.supportedQualities ?? "",
  };
};

/**
 * 用内置能力库强制填充模型项的能力字段（显式按钮入口）。
 *
 * 与 `applyCapability` 的区别：**不做「未定制」判定**，用户点击按钮即视为
 * 明确要求套用能力库，无条件覆盖 6 个能力字段（但仍不改 model / name /
 * customPrompt）。未收录的模型返回 null，由调用方提示「未收录」。
 */
export const forceApplyCapability = (
  item: ImageGenModelItem,
): ImageGenModelItem | null => {
  const next = resolveModelCapability(item.model);
  if (!next) {
    return null;
  }
  return {
    ...item,
    defaultSize: next.defaultSize,
    defaultQuality: next.defaultQuality,
    supportedRatios: next.supportedRatios,
    supportedResolutions: next.supportedResolutions,
    supportedThinking: next.supportedThinking,
    supportedQualities: next.supportedQualities ?? "",
  };
};

/** 从 API 返回的模型列表中筛选生图模型。
 *
 * 官方渠道的模型名有固定前缀（gpt-image / dall-e / imagen-*），可以按名筛。
 * 自建的 OpenAI 兼容工作流端点不遵循这套命名 —— 模型名就是工作流
 * 文件名 —— 所以调用方可以传 allowAll 关掉筛选，否则下拉框永远是空的。
 */
export const filterImageModels = (
  models: Model[],
  provider: string,
  options?: { allowAll?: boolean },
): Model[] => {
  if (options?.allowAll) {
    return models;
  }
  if (provider === "gemini") {
    return models.filter((model) => {
      const id = model.id.toLowerCase();
      return id.includes("-image") || id.startsWith("imagen");
    });
  }
  if (provider === "novelai") {
    return models.filter((model) => {
      const id = model.id.toLowerCase();
      return id.includes("nai-diffusion");
    });
  }
  return models.filter((model) => {
    const id = model.id.toLowerCase();
    return id.includes("gpt-image") || id.includes("dall-e");
  });
};

/** 根据模型 ID 推断能力标签（i18n 键）。 */
export const getModelCapabilities = (modelId: string): string[] => {
  const id = modelId.toLowerCase();
  if (id.includes("gemini-nano-banana-2.1")) {
    return [
      "cap4k",
      "capStream",
      "capImageToImage",
      "capThinking",
      "capImageSearch",
    ];
  }
  if (id.includes("gemini-3.1-flash-lite-image")) {
    return ["cap1kOnly", "capFast"];
  }
  if (id.includes("gemini-3.1-flash-image")) {
    return [
      "cap4k",
      "capStream",
      "capImageToImage",
      "capThinking",
      "capImageSearch",
    ];
  }
  if (id.includes("gemini-3-pro-image")) {
    return ["cap4k", "capImageToImage", "capThinking", "capInterleaved"];
  }
  if (id.includes("gemini-2.5-flash-image")) {
    return ["cap1kOnly", "capUpTo3Images", "capLegacy"];
  }
  if (id.startsWith("imagen")) {
    return ["capDeprecated"];
  }
  if (id.includes("nai-diffusion")) {
    return ["capImageToImage"];
  }
  if (id.includes("gpt-image-2")) {
    return ["cap4k", "capStream", "capImageToImage"];
  }
  if (id.includes("chatgpt-image")) {
    return ["cap4k", "capStream", "capImageToImage"];
  }
  if (id.includes("grok-imagine")) {
    // xAI Grok Imagine：OpenAI 兼容协议，比例+分辨率（1k/2k），支持图生图
    return ["cap2k", "capImageToImage"];
  }
  if (id.includes("dall-e")) {
    return ["capTextToImageOnly"];
  }
  return [];
};

/** 已知生图模型知识表条目（别名 / 预览 / 弃用）。 */
export type KnownImageModel = {
  id: string;
  provider: ImageGenProvider;
  alias?: string;
  preview?: boolean;
  deprecated?: boolean;
};

/**
 * ComfyUI 工作流标识 → 模型 ID（`anima-t2i.api.json` → `anima-t2i`）。
 *
 * ComfyUI 渠道里「模型」就是工作流：Agent 侧 `imagegen-generate(model: "anima-t2i")`
 * 拿到的必须与设置页选中的工作流同名。逻辑名来自 ComfyUI 自己的目录命名，
 * 因此这里只按约定剥掉目录前缀与 `.json` 后缀，不做任何猜测式改写。
 */
export const comfyModelIdFromWorkflow = (identifier: string): string =>
  identifier
    .trim()
    .replace(/^workflows\//i, "")
    .replace(/\.api\.json$/i, "")
    .replace(/\.json$/i, "");

/**
 * ComfyUI 模型项绑定补丁：model 与 workflow 必须同一次落盘。
 *
 * 解析失败时调用方根本不调用本函数，因此不会出现「模型 ID 已换新、
 * workflow 仍指旧图」的半成品状态。
 */
export type ComfyBindingItemLike = {
  model: string;
  workflow?: string;
  paramMap?: string;
  paramsSchema?: string;
};

export const applyComfyBindingPatch = <T extends ComfyBindingItemLike>(
  item: T,
  patch: { workflow: string; nextModelId?: string; contractJson?: string },
): T => {
  const contract = patch.contractJson?.trim() ?? "";
  return {
    ...item,
    ...(patch.nextModelId ? { model: patch.nextModelId } : {}),
    workflow: patch.workflow,
    // 换工作流后旧参数映射立即作废（节点可能完全不同）。
    paramMap: "",
    ...(contract ? { paramsSchema: contract } : {}),
  } as T;
};

/**
 * 把绑定补丁应用到模型列表，并在**换绑的是默认项**时同步默认指针。
 *
 * 否则保存时按旧 `channel.model` 找不到该项，会回退到第一个模型：
 * 用户只是把 B 换绑成 C，下一次不指定工作流的生图却跑到了 A。
 */
export const applyComfyBindingToChannel = <T extends ComfyBindingItemLike>(
  models: T[],
  defaultModel: string | undefined,
  index: number,
  patch: { workflow: string; nextModelId?: string; contractJson?: string },
): { models: T[]; defaultModel: string | undefined } => {
  if (index < 0 || index >= models.length) {
    return { models, defaultModel };
  }
  const previousModel = models[index].model;
  const nextModels = models.slice();
  nextModels[index] = applyComfyBindingPatch(models[index], patch);
  const wasDefault =
    (defaultModel ?? "").trim() !== "" &&
    (defaultModel ?? "").trim() === previousModel.trim();
  return {
    models: nextModels,
    defaultModel:
      wasDefault && patch.nextModelId ? patch.nextModelId : defaultModel,
  };
};

/** 统一的 ComfyUI 端点归一化：空地址回退默认端口，去掉尾斜杠。 */
export const comfyEndpointKey = (baseUrl: string | undefined): string =>
  ((baseUrl ?? "").trim() || "http://127.0.0.1:8188").replace(/\/+$/, "");

/**
 * 目录刷新结果是否属于「当前地址 + 最新一代请求」。
 *
 * 旧地址的慢响应、或同一地址的旧一代请求，都不能覆盖当前列表。
 */
export const shouldApplyComfyDirectory = (
  seq: number,
  currentSeq: number,
  endpointKey: string,
  currentEndpointKey: string,
): boolean => seq === currentSeq && endpointKey === currentEndpointKey;

/** 探测结果：stale = 已被更新一代取代，不代表当前地址连不上。 */
export type ComfyServiceProbeStatus = "connected" | "unreachable" | "stale";

/** 只有「当前地址 + 探测成功」才允许继续刷新目录与预检。 */
export const shouldContinueComfyRecheck = (
  status: ComfyServiceProbeStatus,
  endpointKey: string,
  currentEndpointKey: string,
): boolean => status === "connected" && endpointKey === currentEndpointKey;

/** 只有「当前地址 + 确实连不上」才允许清空画布与预检。 */
export const shouldClearComfyStateAfterProbe = (
  status: ComfyServiceProbeStatus,
  endpointKey: string,
  currentEndpointKey: string,
): boolean => status === "unreachable" && endpointKey === currentEndpointKey;
