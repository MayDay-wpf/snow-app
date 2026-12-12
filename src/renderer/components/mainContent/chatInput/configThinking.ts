import type { ApiConfigRecord } from "../../../../preload";
import {
  mergeResponsesNativeToolsConfig,
  parseAnthropicWebSearchConfig,
  parseGoogleSearchConfig,
  parseResponsesNativeToolsConfig,
  type ResponsesNativeToolsConfig,
  type ResponsesNativeToolsOverride,
  type WebSearchMode,
} from "../../../../shared/nativeTools";
import {
  DEFAULT_THINKING_VALUE,
  THINKING_OPTIONS_BY_METHOD,
} from "./constants";
import type { RequestMethod } from "./types";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const normalizeRequestMethod = (value: unknown): RequestMethod => {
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

const parseConfigJson = (configJson: string): Record<string, unknown> => {
  try {
    const parsed: unknown = JSON.parse(configJson);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

const readNestedString = (
  source: Record<string, unknown>,
  key: string,
): string | undefined => {
  const value = source[key];
  return typeof value === "string" ? value : undefined;
};

const readNestedBoolean = (
  source: Record<string, unknown>,
  key: string,
): boolean | undefined => {
  const value = source[key];
  return typeof value === "boolean" ? value : undefined;
};

const resolveThinkingValue = (
  thinkingConfig: Record<string, unknown>,
  valueKey: string,
): string => {
  if (readNestedBoolean(thinkingConfig, "enabled") === false) {
    return "none";
  }

  const configuredValue = readNestedString(thinkingConfig, valueKey)?.trim();
  return configuredValue || DEFAULT_THINKING_VALUE;
};

export const getThinkingValueFromConfig = (config: ApiConfigRecord): string => {
  const parsedConfig = parseConfigJson(config.configJson);
  const snowcfg = isRecord(parsedConfig.snowcfg) ? parsedConfig.snowcfg : {};
  const requestMethod = normalizeRequestMethod(
    config.requestMethod || snowcfg.requestMethod,
  );
  if (requestMethod === "anthropic") {
    const thinking = isRecord(snowcfg.thinking) ? snowcfg.thinking : {};
    return resolveThinkingValue(thinking, "effort");
  }

  if (requestMethod === "gemini" || requestMethod === "interactions") {
    const geminiThinking = isRecord(snowcfg.geminiThinking)
      ? snowcfg.geminiThinking
      : {};
    return resolveThinkingValue(geminiThinking, "thinkingLevel");
  }

  if (requestMethod === "responses") {
    const responsesReasoning = isRecord(snowcfg.responsesReasoning)
      ? snowcfg.responsesReasoning
      : {};
    return resolveThinkingValue(responsesReasoning, "effort");
  }

  const chatThinking = isRecord(snowcfg.chatThinking)
    ? snowcfg.chatThinking
    : {};
  return resolveThinkingValue(chatThinking, "reasoning_effort");
};

/**
 * 解析一次请求实际生效的思考强度：父会话（主流程）为本次发送捕获的显式
 * 覆盖值优先，但它必须属于该 Profile 请求方法支持的档位；否则回落该
 * Profile 自身配置的默认值。用于子代理 / Workflow 节点等派生运行——
 * 它们跟随父会话/会话在输入区选定的思考强度，而不是静默改用 Profile 默认。
 */
export const resolveEffectiveThinkingValue = (
  config: ApiConfigRecord,
  override: string | null | undefined,
): string => {
  const requested = override?.trim();
  if (requested) {
    const method = normalizeRequestMethod(config.requestMethod);
    const supported = THINKING_OPTIONS_BY_METHOD[method].some(
      (option) => option.value === requested,
    );
    if (supported) {
      return requested;
    }
  }
  return getThinkingValueFromConfig(config);
};

export const getResponsesFastModeFromConfig = (
  config: ApiConfigRecord,
): string => {
  const parsedConfig = parseConfigJson(config.configJson);
  const snowcfg = isRecord(parsedConfig.snowcfg) ? parsedConfig.snowcfg : {};
  const value = snowcfg.responsesFastMode;
  if (value === "fast" || value === "ultrafast") return value;
  return value === true ? "fast" : "off";
};

const buildConfigJsonWithThinking = (
  config: ApiConfigRecord,
  thinkingValue: string,
): string => {
  const parsedConfig = parseConfigJson(config.configJson);
  const snowcfg = {
    ...(isRecord(parsedConfig.snowcfg) ? parsedConfig.snowcfg : {}),
  };
  const requestMethod = normalizeRequestMethod(
    config.requestMethod || snowcfg.requestMethod,
  );
  const isThinkingEnabled = thinkingValue !== "none";

  snowcfg.requestMethod = config.requestMethod || requestMethod;

  if (requestMethod === "anthropic") {
    snowcfg.thinking = {
      type: "adaptive",
      enabled: isThinkingEnabled,
      effort: thinkingValue,
    };
  } else if (requestMethod === "gemini" || requestMethod === "interactions") {
    snowcfg.geminiThinking = {
      enabled: isThinkingEnabled,
      thinkingLevel: thinkingValue,
    };
  } else if (requestMethod === "responses") {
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

export const toConfigUpdatePayload = (
  config: ApiConfigRecord,
  thinkingValue: string,
): ApiConfigRecord => ({
  ...config,
  apiKey: "",
  visionApiKey: "",
  visionBaseUrlMode: config.visionBaseUrlMode || "auto",
  configJson: buildConfigJsonWithThinking(config, thinkingValue),
});

const buildConfigJsonWithModel = (
  config: ApiConfigRecord,
  modelId: string,
): string => {
  const parsedConfig = parseConfigJson(config.configJson);
  const snowcfg = {
    ...(isRecord(parsedConfig.snowcfg) ? parsedConfig.snowcfg : {}),
    advancedModel: modelId,
  };

  return JSON.stringify({
    ...parsedConfig,
    snowcfg,
  });
};

export const toModelUpdatePayload = (
  config: ApiConfigRecord,
  modelId: string,
): ApiConfigRecord => ({
  ...config,
  apiKey: "",
  visionApiKey: "",
  visionBaseUrlMode: config.visionBaseUrlMode || "auto",
  advancedModel: modelId,
  configJson: buildConfigJsonWithModel(config, modelId),
});

export const getResponsesNativeToolsFromConfig = (
  config: ApiConfigRecord | null | undefined,
): ResponsesNativeToolsConfig =>
  parseResponsesNativeToolsConfig(config?.configJson);

export const getGoogleSearchFromConfig = (
  config: ApiConfigRecord | null | undefined,
): boolean => parseGoogleSearchConfig(config?.configJson);

export const getAnthropicWebSearchFromConfig = (
  config: ApiConfigRecord | null | undefined,
): boolean => parseAnthropicWebSearchConfig(config?.configJson);

export const supportsNativeWebSearchToggle = (
  requestMethod: RequestMethod,
): boolean =>
  requestMethod === "responses" ||
  requestMethod === "gemini" ||
  requestMethod === "interactions" ||
  requestMethod === "anthropic";

export const resolveEffectiveWebSearchEnabled = (
  requestMethod: RequestMethod,
  config: ApiConfigRecord | null | undefined,
  override: ResponsesNativeToolsOverride | null | undefined,
): boolean => {
  if (requestMethod === "responses") {
    const base = getResponsesNativeToolsFromConfig(config);
    const effective = mergeResponsesNativeToolsConfig(base, override);
    return effective.webSearch !== "off";
  }
  if (requestMethod === "gemini" || requestMethod === "interactions") {
    if (override?.googleSearch !== undefined) {
      return override.googleSearch;
    }
    if (override?.webSearch !== undefined) {
      return override.webSearch !== "off";
    }
    return getGoogleSearchFromConfig(config);
  }
  if (requestMethod === "anthropic") {
    if (override?.anthropicWebSearch !== undefined) {
      return override.anthropicWebSearch;
    }
    if (override?.webSearch !== undefined) {
      return override.webSearch !== "off";
    }
    return getAnthropicWebSearchFromConfig(config);
  }
  return false;
};

export const normalizeResponsesNativeToolsOverride = (
  base: ResponsesNativeToolsConfig,
  candidate: ResponsesNativeToolsOverride | null | undefined,
): ResponsesNativeToolsOverride | null => {
  if (!candidate) {
    return null;
  }
  const next: ResponsesNativeToolsOverride = {};
  if (
    candidate.webSearch !== undefined &&
    candidate.webSearch !== base.webSearch
  ) {
    next.webSearch = candidate.webSearch;
  }
  if (
    candidate.codeInterpreter !== undefined &&
    candidate.codeInterpreter !== base.codeInterpreter
  ) {
    next.codeInterpreter = candidate.codeInterpreter;
  }
  if (
    candidate.imageGeneration !== undefined &&
    candidate.imageGeneration !== base.imageGeneration
  ) {
    next.imageGeneration = candidate.imageGeneration;
  }
  if (
    candidate.fileSearch !== undefined &&
    candidate.fileSearch.enabled !== undefined &&
    candidate.fileSearch.enabled !== base.fileSearch.enabled
  ) {
    next.fileSearch = {
      enabled: candidate.fileSearch.enabled,
      ...(candidate.fileSearch.vectorStoreIds !== undefined
        ? { vectorStoreIds: candidate.fileSearch.vectorStoreIds }
        : {}),
      ...(candidate.fileSearch.maxNumResults !== undefined
        ? { maxNumResults: candidate.fileSearch.maxNumResults }
        : {}),
    };
  }
  if (
    candidate.videoRead !== undefined &&
    candidate.videoRead !== base.videoRead
  ) {
    next.videoRead = candidate.videoRead;
  }
  if (candidate.googleSearch !== undefined) {
    next.googleSearch = candidate.googleSearch;
  }
  if (candidate.anthropicWebSearch !== undefined) {
    next.anthropicWebSearch = candidate.anthropicWebSearch;
  }
  return Object.keys(next).length > 0 ? next : null;
};

export const toggleQuickWebSearchOverride = (
  requestMethod: RequestMethod,
  config: ApiConfigRecord | null | undefined,
  prevOverride: ResponsesNativeToolsOverride | null | undefined,
): ResponsesNativeToolsOverride | null => {
  const currentlyEnabled = resolveEffectiveWebSearchEnabled(
    requestMethod,
    config,
    prevOverride,
  );
  const nextEnabled = !currentlyEnabled;
  if (requestMethod === "responses") {
    const base = getResponsesNativeToolsFromConfig(config);
    const nextMode: WebSearchMode = nextEnabled
      ? base.webSearch !== "off"
        ? base.webSearch
        : "live"
      : "off";
    return normalizeResponsesNativeToolsOverride(base, {
      ...(prevOverride ?? {}),
      webSearch: nextMode,
    });
  }
  if (requestMethod === "gemini" || requestMethod === "interactions") {
    const baseEnabled = getGoogleSearchFromConfig(config);
    return nextEnabled === baseEnabled ? null : { googleSearch: nextEnabled };
  }
  if (requestMethod === "anthropic") {
    const baseEnabled = getAnthropicWebSearchFromConfig(config);
    return nextEnabled === baseEnabled
      ? null
      : { anthropicWebSearch: nextEnabled };
  }
  return null;
};
