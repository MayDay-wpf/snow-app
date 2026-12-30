import type { ApiConfigInput, ApiConfigRecord } from "../../../../preload";
import { supportsFastMode } from "../../../../shared/fastMode";
import { parseVideoUploadConfig } from "../../../../shared/videoUpload";
import {
  buildModelParamOverrideMap,
  firstInvalidModelOverride,
  modelParamOverrideRows,
  parseParamOverrideText,
  profileParamOverrideText,
} from "../../../../shared/modelParamOverrides";
import {
  createDefaultResponsesNativeToolsConfig,
  parseAnthropicWebSearchConfig,
  parseResponsesNativeToolsConfig,
} from "../../../../shared/nativeTools";
import {
  DEFAULT_API_BASE_URL,
  DEFAULT_REQUEST_METHOD,
} from "./apiSettingsConstants";
import {
  ASYNC_COMPRESS_MAX_THRESHOLD_PERCENT,
  DEFAULT_AUTO_COMPRESS_THRESHOLD_PERCENT,
  calculateAutoCompressThresholdPercent,
  calculateAutoCompressThresholdTokens,
  normalizeAutoCompressThresholdPercent,
} from "./autoCompressThreshold";
import {
  DEFAULT_TOOL_RESULT_LIMIT_PERCENT,
  TOOL_RESULT_LIMIT_MAX_PERCENT,
  normalizeToolResultLimitPercent,
} from "./toolResultLimit";
import {
  DEFAULT_THINKING_VALUE,
  THINKING_OPTIONS_BY_METHOD,
} from "../../mainContent/chatInput/constants";
import type { ApiConfigFormData } from "./types";

type RequestMethod =
  "chat" | "responses" | "gemini" | "anthropic" | "interactions";

const normalizeRequestMethod = (value: string): RequestMethod => {
  if (
    value === "responses" ||
    value === "gemini" ||
    value === "anthropic" ||
    value === "interactions"
  ) {
    return value;
  }
  return "chat";
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseConfigJson = (configJson: string): Record<string, unknown> => {
  try {
    const parsed: unknown = JSON.parse(configJson);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

const readSnowcfg = (configJson: string): Record<string, unknown> => {
  const parsed = parseConfigJson(configJson);
  return isRecord(parsed.snowcfg) ? parsed.snowcfg : {};
};

export const extractToolResultTokenLimitFromConfigJson = (
  configJson: string,
  maxContextTokens?: number | null,
): string => {
  const raw = readSnowcfg(configJson).toolResultTokenLimit;
  const parsed =
    typeof raw === "number"
      ? raw
      : typeof raw === "string"
        ? Number.parseInt(raw, 10)
        : Number.NaN;
  // 旧版存的是绝对 token 数（如 100000）。直接按百分比 clamp 会变成 100%
  // （等于不限制），这里按当前上下文换算成等价百分比，保存后语义一致。
  if (Number.isFinite(parsed) && parsed > TOOL_RESULT_LIMIT_MAX_PERCENT) {
    const context =
      typeof maxContextTokens === "number" && maxContextTokens > 0
        ? maxContextTokens
        : 256_000;
    return String(
      normalizeToolResultLimitPercent(Math.round((parsed * 100) / context)),
    );
  }
  return String(
    normalizeToolResultLimitPercent(
      typeof raw === "string" || typeof raw === "number" ? raw : undefined,
    ),
  );
};

/** 读取异步压缩开关（snowcfg.asyncCompress，默认关闭） */
export const extractAsyncCompressFromConfigJson = (
  configJson: string,
): boolean => readSnowcfg(configJson).asyncCompress === true;

export const extractResponsesVerbosityFromConfigJson = (
  configJson: string,
): string => {
  const value = readSnowcfg(configJson).responsesVerbosity;
  return value === "low" || value === "medium" || value === "high" ? value : "";
};

export const extractResponsesServiceTierFromConfigJson = (
  configJson: string,
  requestMethod?: string,
): string => {
  const value = readSnowcfg(configJson).responsesFastMode;
  if (value === "ultrafast" && requestMethod !== "chat") return value;
  return value === "fast" || value === true ? "fast" : "";
};

export const resolveChatFastMode = (
  data: ApiConfigFormData,
): "fast" | "off" | undefined => {
  if (
    data.requestMethod !== "chat" ||
    !supportsFastMode("chat", data.advancedModel)
  ) {
    return undefined;
  }
  return data.responsesServiceTier === "fast" ? "fast" : "off";
};

/** 读取 Responses WebSocket 开关（snowcfg.responsesWebSocket，默认关闭） */
export const extractResponsesWebSocketFromConfigJson = (
  configJson: string,
): boolean => readSnowcfg(configJson).responsesWebSocket === true;

/** 读取 gemini 渠道的谷歌搜索联网开关（snowcfg.googleSearch） */
export const extractGoogleSearchFromConfigJson = (
  configJson: string,
): boolean => readSnowcfg(configJson).googleSearch === true;

/** 读取 1M 上下文开关（snowcfg.enable1mContext）。
 *  开启后所有 anthropic 请求都会携带 context-1m beta 头，
 *  与模型名 `[1M]` 标记互为兜底（任一成立即生效）。 */
export const extractOneMContextFromConfigJson = (configJson: string): boolean =>
  readSnowcfg(configJson).enable1mContext === true;

/** 读取上下文上限是否跟随模型（snowcfg.maxContextTokensFollowModel）。
 *  缺省视为跟随：旧档案没有该标记时保持「切换模型自动同步窗口」的既有行为。 */
export const extractMaxContextTokensFollowModel = (
  configJson: string,
): boolean => readSnowcfg(configJson).maxContextTokensFollowModel !== false;

/** 读取输出上限是否跟随模型（snowcfg.maxTokensFollowModel），缺省视为跟随。 */
export const extractMaxTokensFollowModel = (configJson: string): boolean =>
  readSnowcfg(configJson).maxTokensFollowModel !== false;

/** 读取 Anthropic 缓存 TTL（snowcfg.anthropicCacheTtl，默认 5m）。 */
export const extractAnthropicCacheTtlFromConfigJson = (
  configJson: string,
): string => (readSnowcfg(configJson).anthropicCacheTtl === "1h" ? "1h" : "5m");

/** 读取 gemini 视觉（图片模型）渠道的谷歌搜索联网开关（snowcfg.visionGoogleSearch） */
export const extractVisionGoogleSearchFromConfigJson = (
  configJson: string,
): boolean => readSnowcfg(configJson).visionGoogleSearch === true;

/** 读取视觉模型的思考开关（snowcfg.visionThinking.enabled，默认关闭） */
export const extractVisionThinkingEnabledFromConfigJson = (
  configJson: string,
): boolean => {
  const thinking = readSnowcfg(configJson).visionThinking;
  return (
    typeof thinking === "object" &&
    thinking !== null &&
    (thinking as { enabled?: unknown }).enabled === true
  );
};

/** 读取视觉模型的思考强度（snowcfg.visionThinking.reasoning_effort） */
export const extractVisionThinkingEffortFromConfigJson = (
  configJson: string,
): string => {
  const thinking = readSnowcfg(configJson).visionThinking;
  if (typeof thinking !== "object" || thinking === null) return "";
  const effort = (thinking as { reasoning_effort?: unknown }).reasoning_effort;
  return typeof effort === "string" && effort.trim() ? effort : "";
};

/** 读取视觉模型的最大输出 tokens（snowcfg.visionMaxTokens，默认 4096） */
export const extractVisionMaxTokensFromConfigJson = (
  configJson: string,
): string => {
  const value = readSnowcfg(configJson).visionMaxTokens;
  return typeof value === "number" && value > 0 ? String(value) : "";
};

/** 读取视觉文本化的最大并发数（snowcfg.visionMaxConcurrency，默认 8） */
export const extractVisionMaxConcurrencyFromConfigJson = (
  configJson: string,
): string => {
  const value = readSnowcfg(configJson).visionMaxConcurrency;
  return typeof value === "number" && value > 0 ? String(value) : "";
};

/**
 * Validates a thinking value against the available options for the given
 * request method. Returns the value itself when it is a known option for
 * the method, otherwise falls back to DEFAULT_THINKING_VALUE.
 */
export const resolveThinkingValue = (
  thinkingValue: string,
  requestMethod: string,
): string => {
  const method = normalizeRequestMethod(requestMethod);
  const options = THINKING_OPTIONS_BY_METHOD[method];
  const isValid = options.some((option) => option.value === thinkingValue);
  return isValid ? thinkingValue : DEFAULT_THINKING_VALUE;
};

/**
 * Builds the configJson string with thinking configuration applied to the
 * correct snowcfg key for the given request method. Each method uses a
 * different key name and value-field name:
 *   chat      -> chatThinking.reasoning_effort
 *   responses -> responsesReasoning.effort
 *   gemini    -> geminiThinking.thinkingLevel
 *   anthropic -> thinking.effort
 */
const buildConfigJsonWithThinking = (
  thinkingValue: string,
  requestMethod: string,
  configJson: string,
  snowcfgOverrides: Record<string, unknown>,
): string => {
  const method = normalizeRequestMethod(requestMethod);
  const isThinkingEnabled = thinkingValue !== "none";
  const parsedConfig = parseConfigJson(configJson);
  const existingSnowcfg = isRecord(parsedConfig.snowcfg)
    ? parsedConfig.snowcfg
    : {};
  const snowcfg: Record<string, unknown> = {
    ...existingSnowcfg,
    ...snowcfgOverrides,
  };
  snowcfg.requestMethod = requestMethod || method;

  if (method === "anthropic") {
    snowcfg.thinking = {
      type: "adaptive",
      enabled: isThinkingEnabled,
      effort: thinkingValue,
    };
  } else if (method === "gemini" || method === "interactions") {
    snowcfg.geminiThinking = {
      enabled: isThinkingEnabled,
      thinkingLevel: thinkingValue,
    };
  } else if (method === "responses") {
    snowcfg.responsesReasoning = {
      enabled: isThinkingEnabled,
      effort: thinkingValue,
    };
  } else {
    snowcfg.chatThinking = {
      enabled: isThinkingEnabled,
      reasoning_effort: thinkingValue,
    };
  }

  return JSON.stringify({
    ...parsedConfig,
    snowcfg,
  });
};

/**
 * Extracts the thinking value from a configJson string, reading the correct
 * snowcfg key based on the request method. Falls back to DEFAULT_THINKING_VALUE
 * when the config is missing or the thinking section is absent.
 */
export const extractThinkingValueFromConfigJson = (
  configJson: string,
  requestMethod: string,
): string => {
  try {
    const parsed = JSON.parse(configJson);
    const snowcfg = parsed?.snowcfg;
    if (typeof snowcfg !== "object" || snowcfg === null) {
      return DEFAULT_THINKING_VALUE;
    }

    const method = normalizeRequestMethod(requestMethod);
    let section: Record<string, unknown> | undefined;

    if (method === "anthropic") {
      section = snowcfg.thinking;
    } else if (method === "gemini" || method === "interactions") {
      section = snowcfg.geminiThinking;
    } else if (method === "responses") {
      section = snowcfg.responsesReasoning;
    } else {
      section = snowcfg.chatThinking;
    }

    if (typeof section !== "object" || section === null) {
      return DEFAULT_THINKING_VALUE;
    }

    if (section.enabled === false) {
      return "none";
    }

    const valueKey =
      method === "anthropic"
        ? "effort"
        : method === "gemini" || method === "interactions"
          ? "thinkingLevel"
          : method === "responses"
            ? "effort"
            : "reasoning_effort";

    const value = section[valueKey];
    return typeof value === "string" && value.trim()
      ? value
      : DEFAULT_THINKING_VALUE;
  } catch {
    return DEFAULT_THINKING_VALUE;
  }
};

export function apiConfigToForm(config: ApiConfigRecord): ApiConfigFormData {
  const nativeTools = parseResponsesNativeToolsConfig(config.configJson);
  const videoUpload = parseVideoUploadConfig(config.configJson);
  return {
    profileName: config.profileName,
    displayName: config.displayName,
    baseUrl: config.baseUrl || DEFAULT_API_BASE_URL,
    baseUrlMode: config.baseUrlMode || "auto",
    apiKey: config.apiKey || "",
    requestMethod: config.requestMethod || DEFAULT_REQUEST_METHOD,
    advancedModel: config.advancedModel || "",
    basicModel: config.basicModel || "",
    isActive: config.isActive,
    supportsVision: config.supportsVision,
    supportsVideo: videoUpload.supportsVideo,
    videoUploadUrl: videoUpload.videoUploadUrl,
    visionBaseUrl: config.visionBaseUrl || "",
    visionApiKey: config.visionApiKey || "",
    visionRequestMethod: config.visionRequestMethod || DEFAULT_REQUEST_METHOD,
    visionModel: config.visionModel || "",
    maxContextTokens:
      config.maxContextTokens != null ? String(config.maxContextTokens) : "",
    maxTokens: config.maxTokens != null ? String(config.maxTokens) : "",
    modelOverrides: modelParamOverrideRows(config.configJson),
    paramOverride: profileParamOverrideText(config.configJson),
    maxContextTokensFollowModel: extractMaxContextTokensFollowModel(
      config.configJson,
    ),
    maxTokensFollowModel: extractMaxTokensFollowModel(config.configJson),
    streamIdleTimeoutSec:
      config.streamIdleTimeoutSec != null
        ? String(config.streamIdleTimeoutSec)
        : "",
    enableAutoCompress: config.enableAutoCompress ?? true,
    autoCompressThreshold: calculateAutoCompressThresholdPercent(
      config.maxContextTokens,
      config.autoCompressThreshold,
    ),
    asyncCompress: extractAsyncCompressFromConfigJson(config.configJson),
    toolResultTokenLimit: extractToolResultTokenLimitFromConfigJson(
      config.configJson,
      config.maxContextTokens,
    ),
    maxRetries: config.maxRetries != null ? String(config.maxRetries) : "",
    retryBaseDelayMs:
      config.retryBaseDelayMs != null ? String(config.retryBaseDelayMs) : "",
    partialRetryMaxChars:
      config.partialRetryMaxChars != null
        ? String(config.partialRetryMaxChars)
        : "",
    systemPromptIdsJson: config.systemPromptIdsJson ?? "",
    customHeaderSchemeId: config.customHeaderSchemeId ?? "",
    thinkingValue: extractThinkingValueFromConfigJson(
      config.configJson,
      config.requestMethod || DEFAULT_REQUEST_METHOD,
    ),
    responsesVerbosity: extractResponsesVerbosityFromConfigJson(
      config.configJson,
    ),
    responsesServiceTier: extractResponsesServiceTierFromConfigJson(
      config.configJson,
      config.requestMethod || DEFAULT_REQUEST_METHOD,
    ),
    responsesWebSocket: extractResponsesWebSocketFromConfigJson(
      config.configJson,
    ),
    responsesWebSearch: nativeTools.webSearch,
    responsesImageGeneration: nativeTools.imageGeneration,
    responsesVideoRead: nativeTools.videoRead,
    responsesToolSearch: nativeTools.toolSearch,
    responsesApplyPatch: nativeTools.applyPatch,
    anthropicWebSearch: parseAnthropicWebSearchConfig(config.configJson),
    googleSearch: extractGoogleSearchFromConfigJson(config.configJson),
    oneMContext: extractOneMContextFromConfigJson(config.configJson),
    anthropicCacheTtl: extractAnthropicCacheTtlFromConfigJson(
      config.configJson,
    ),
    visionGoogleSearch: extractVisionGoogleSearchFromConfigJson(
      config.configJson,
    ),
    visionThinkingEnabled: extractVisionThinkingEnabledFromConfigJson(
      config.configJson,
    ),
    visionThinkingEffort: extractVisionThinkingEffortFromConfigJson(
      config.configJson,
    ),
    visionMaxTokens: extractVisionMaxTokensFromConfigJson(config.configJson),
    visionMaxConcurrency: extractVisionMaxConcurrencyFromConfigJson(
      config.configJson,
    ),
    proxyId: "",
    configJson: config.configJson,
  };
}

export type RetryCategoryState = {
  enabled: boolean;
  keywords: string;
};

export type RetryConfigState = {
  always: boolean;
  categories: Record<string, RetryCategoryState>;
  customKeywords: string;
};

export const parseRetryPolicy = (raw: string | null): RetryConfigState => {
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  const policy = isRecord(parsed) ? parsed : {};
  const categories: Record<string, RetryCategoryState> = {};
  const storedCategories = isRecord(policy.categories) ? policy.categories : {};

  for (const [id, value] of Object.entries(storedCategories)) {
    if (!isRecord(value)) continue;
    categories[id] = {
      enabled: value.enabled !== false,
      keywords: typeof value.keywords === "string" ? value.keywords : "",
    };
  }

  return {
    always: policy.always === true,
    categories,
    customKeywords:
      typeof policy.customKeywords === "string" ? policy.customKeywords : "",
  };
};

export const serializeRetryPolicy = (state: RetryConfigState): string =>
  JSON.stringify({
    always: state.always,
    categories: state.categories,
    customKeywords: state.customKeywords,
  });

export const emptyApiConfigForm = (
  index: number,
  active: boolean,
): ApiConfigFormData => {
  const nativeToolDefaults = createDefaultResponsesNativeToolsConfig();
  return {
    profileName: `manual-${index}`,
    displayName: "",
    baseUrl: DEFAULT_API_BASE_URL,
    baseUrlMode: "auto",
    apiKey: "",
    requestMethod: DEFAULT_REQUEST_METHOD,
    advancedModel: "",
    basicModel: "",
    isActive: active,
    supportsVision: true,
    supportsVideo: false,
    videoUploadUrl: "",
    visionBaseUrl: "",
    visionApiKey: "",
    visionRequestMethod: DEFAULT_REQUEST_METHOD,
    visionModel: "",
    maxContextTokens: "",
    maxTokens: "",
    modelOverrides: [],
    paramOverride: "",
    maxContextTokensFollowModel: true,
    maxTokensFollowModel: true,
    streamIdleTimeoutSec: "",
    enableAutoCompress: true,
    autoCompressThreshold: String(DEFAULT_AUTO_COMPRESS_THRESHOLD_PERCENT),
    asyncCompress: false,
    toolResultTokenLimit: String(DEFAULT_TOOL_RESULT_LIMIT_PERCENT),
    maxRetries: "5",
    retryBaseDelayMs: "",
    partialRetryMaxChars: "1000",
    systemPromptIdsJson: "",
    customHeaderSchemeId: "",
    thinkingValue: DEFAULT_THINKING_VALUE,
    oneMContext: false,
    anthropicCacheTtl: "5m",
    responsesVerbosity: "",
    responsesServiceTier: "",
    responsesWebSocket: false,
    responsesWebSearch: nativeToolDefaults.webSearch,
    responsesImageGeneration: nativeToolDefaults.imageGeneration,
    responsesVideoRead: nativeToolDefaults.videoRead,
    responsesToolSearch: nativeToolDefaults.toolSearch,
    responsesApplyPatch: nativeToolDefaults.applyPatch,
    anthropicWebSearch: false,
    googleSearch: false,
    visionGoogleSearch: false,
    visionThinkingEnabled: false,
    visionThinkingEffort: "",
    visionMaxTokens: "",
    visionMaxConcurrency: "",
    proxyId: "",
    configJson: "{}",
  };
};

export const parseOptionalInteger = (value: string): number | null => {
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? null : parsed;
};

/** 保存前校验高级参数覆盖 JSON；合法时返回 null。 */
export const validateAdvancedOverrideJson = (
  data: ApiConfigFormData,
):
  | { field: "modelOverrides"; model: string }
  | { field: "paramOverride" }
  | null => {
  const invalidModel = firstInvalidModelOverride(data.modelOverrides);
  if (invalidModel !== null) {
    return { field: "modelOverrides", model: invalidModel };
  }
  if (
    data.paramOverride.trim() &&
    parseParamOverrideText(data.paramOverride) === undefined
  ) {
    return { field: "paramOverride" };
  }
  return null;
};

export function toApiConfigPayload(
  data: ApiConfigFormData,
  isActive: boolean,
  configCount: number,
  /**
   * 档案来源标记（source）：编辑既有档案时必须回传原值，否则 OAuth 档案
   * （source = oauth-<provider id>）会被改写成 manual，依赖该标记的订阅配额
   * 面板将不再渲染；新建档案使用默认值 manual。
   */
  source = "manual",
): ApiConfigInput {
  const profileName = data.profileName.trim();
  const displayName = data.displayName.trim() || profileName;
  const baseUrl = data.baseUrl.trim() || DEFAULT_API_BASE_URL;
  const requestMethod = data.requestMethod.trim() || DEFAULT_REQUEST_METHOD;
  const advancedModel = data.advancedModel.trim();
  const basicModel = data.basicModel.trim();
  const visionRequestMethod = data.visionRequestMethod.trim() || requestMethod;
  // 后端 upsert 对 config_json 深合并，省略的键会保留旧值；
  // 因此 responses 渠道的「默认/关闭」档位必须显式写入，不能省略键。
  const isResponses = normalizeRequestMethod(requestMethod) === "responses";
  // anthropic 共用 responsesFastMode 键，仅支持 off / fast。
  const isAnthropic = normalizeRequestMethod(requestMethod) === "anthropic";
  const autoCompressThresholdPercent = normalizeAutoCompressThresholdPercent(
    data.autoCompressThreshold,
  );
  const autoCompressThresholdTokens = calculateAutoCompressThresholdTokens(
    data.maxContextTokens,
    autoCompressThresholdPercent,
  );
  const paramOverride = parseParamOverrideText(data.paramOverride);
  const configJson = buildConfigJsonWithThinking(
    data.thinkingValue || DEFAULT_THINKING_VALUE,
    requestMethod,
    data.configJson,
    {
      baseUrl,
      baseUrlMode: data.baseUrlMode,
      requestMethod,
      advancedModel,
      basicModel,
      supportsVision: data.supportsVision,
      supportsVideo: data.supportsVideo,
      videoUploadUrl: data.videoUploadUrl.trim(),
      maxContextTokens:
        parseOptionalInteger(data.maxContextTokens) ?? undefined,
      maxTokens: parseOptionalInteger(data.maxTokens) ?? undefined,
      modelOverrides: buildModelParamOverrideMap(data.modelOverrides),
      paramOverride: paramOverride === undefined ? null : paramOverride,
      maxContextTokensFollowModel: data.maxContextTokensFollowModel,
      maxTokensFollowModel: data.maxTokensFollowModel,
      streamIdleTimeoutSec:
        parseOptionalInteger(data.streamIdleTimeoutSec) ?? undefined,
      enableAutoCompress: data.enableAutoCompress,
      autoCompressThresholdPercent,
      autoCompressThreshold: autoCompressThresholdTokens ?? undefined,
      // 阈值高于 50% 时开关不可见，按关闭保存
      asyncCompress:
        data.asyncCompress &&
        autoCompressThresholdPercent <= ASYNC_COMPRESS_MAX_THRESHOLD_PERCENT,
      toolResultTokenLimit: normalizeToolResultLimitPercent(
        data.toolResultTokenLimit,
      ),
      responsesVerbosity: isResponses
        ? data.responsesVerbosity || ""
        : undefined,
      responsesFastMode: isResponses
        ? data.responsesServiceTier || "off"
        : isAnthropic
          ? data.responsesServiceTier
            ? "fast"
            : "off"
          : resolveChatFastMode(data),
      responsesWebSocket: data.responsesWebSocket,
      responsesNativeTools: isResponses
        ? {
            webSearch: data.responsesWebSearch,
            imageGeneration: data.responsesImageGeneration,
            videoRead: data.responsesVideoRead,
            toolSearch: data.responsesToolSearch,
            applyPatch: data.responsesApplyPatch,
          }
        : null,
      anthropicWebSearch: isAnthropic ? data.anthropicWebSearch : null,
      googleSearch: data.googleSearch,
      enable1mContext: data.oneMContext,
      anthropicCacheTtl: data.anthropicCacheTtl === "1h" ? "1h" : "5m",
      visionGoogleSearch: data.visionGoogleSearch,
      visionThinking: data.visionThinkingEnabled
        ? {
            enabled: true,
            reasoning_effort: data.visionThinkingEffort || undefined,
          }
        : { enabled: false },
      visionMaxTokens: parseOptionalInteger(data.visionMaxTokens) ?? undefined,
      visionMaxConcurrency:
        parseOptionalInteger(data.visionMaxConcurrency) ?? undefined,
    },
  );

  return {
    profileName,
    displayName,
    isActive: isActive || configCount === 0,
    baseUrl,
    baseUrlMode: data.baseUrlMode || "auto",
    apiKey: data.apiKey,
    requestMethod,
    advancedModel,
    basicModel,
    supportsVision: data.supportsVision,
    visionBaseUrl: data.visionBaseUrl.trim(),
    visionBaseUrlMode: "auto",
    visionApiKey: data.visionApiKey,
    visionRequestMethod,
    visionModel: data.visionModel.trim(),
    maxContextTokens: parseOptionalInteger(data.maxContextTokens),
    maxTokens: parseOptionalInteger(data.maxTokens),
    streamIdleTimeoutSec: parseOptionalInteger(data.streamIdleTimeoutSec),
    enableAutoCompress: data.enableAutoCompress,
    autoCompressThreshold: autoCompressThresholdTokens,
    maxRetries: parseOptionalInteger(data.maxRetries),
    retryBaseDelayMs: parseOptionalInteger(data.retryBaseDelayMs),
    partialRetryMaxChars: parseOptionalInteger(data.partialRetryMaxChars),
    systemPromptIdsJson: data.systemPromptIdsJson,
    customHeaderSchemeId: data.customHeaderSchemeId,
    configJson,
    source,
  };
}
