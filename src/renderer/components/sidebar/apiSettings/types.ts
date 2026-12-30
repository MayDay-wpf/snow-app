import type { ApiConfigRecord } from "../../../../preload";
import type { ModelParamOverrideRow } from "../../../../shared/modelParamOverrides";
import type { WebSearchMode } from "../../../../shared/nativeTools";

/** API 配置页标签页：LLM 对话模型 / 图像生成 / 决策模型 / 嵌入模型 / 重排模型 / 重试策略。 */
export type ApiSettingsTab =
  "llm" | "decision" | "embedding" | "reranking" | "retry" | "imagegen";

export type ApiSettingsPanelProps = {
  /** 初始选中的标签页（绘图面板等外部入口直达指定 tab）。 */
  initialTab?: ApiSettingsTab;
};

export type ApiConfigFormData = {
  profileName: string;
  displayName: string;
  baseUrl: string;
  baseUrlMode: string;
  apiKey: string;
  requestMethod: string;
  advancedModel: string;
  basicModel: string;
  isActive: boolean;
  supportsVision: boolean;
  supportsVideo: boolean;
  videoUploadUrl: string;
  visionBaseUrl: string;
  visionApiKey: string;
  visionRequestMethod: string;
  visionModel: string;
  maxContextTokens: string;
  maxTokens: string;
  /** 按模型 id 覆盖上下文窗口 / 输出上限 / 请求体参数（snowcfg.modelOverrides）。 */
  modelOverrides: ModelParamOverrideRow[];
  /** 档案级请求体参数覆盖 JSON（snowcfg.paramOverride），空字符串表示不覆盖。 */
  paramOverride: string;
  /** 上下文上限是否跟随模型（snowcfg.maxContextTokensFollowModel）：
   *  true = 切换模型时自动采用模型规格；false = 固定当前数字，不随模型变化。 */
  maxContextTokensFollowModel: boolean;
  /** 输出上限是否跟随模型（snowcfg.maxTokensFollowModel）。 */
  maxTokensFollowModel: boolean;
  streamIdleTimeoutSec: string;
  enableAutoCompress: boolean;
  autoCompressThreshold: string;
  /** 异步压缩（snowcfg.asyncCompress）：阈值不高于 50% 时可开启。 */
  asyncCompress: boolean;
  toolResultTokenLimit: string;
  maxRetries: string;
  retryBaseDelayMs: string;
  partialRetryMaxChars: string;
  systemPromptIdsJson: string;
  customHeaderSchemeId: string;
  thinkingValue: string;
  /** 1M 上下文开关（anthropic 请求方式）。独立存储于 snowcfg.enable1mContext，
   *  开启后所有 anthropic 请求都会携带 context-1m beta 头，不依赖模型名标记。 */
  oneMContext: boolean;
  /** Anthropic prompt 缓存 TTL（snowcfg.anthropicCacheTtl）："5m" | "1h"。 */
  anthropicCacheTtl: string;
  responsesVerbosity: string;
  /** Responses Fast Mode 档位："" = 关闭，"fast" = priority，"ultrafast"。 */
  responsesServiceTier: string;
  /** Responses WebSocket 开关（snowcfg.responsesWebSocket）。开启后 Responses
   *  请求改用 WebSocket 传输，并在多轮之间复用同一条连接。 */
  responsesWebSocket: boolean;
  /** Responses 原生工具配置（snowcfg.responsesNativeTools）。 */
  responsesWebSearch: WebSearchMode;
  responsesImageGeneration: boolean;
  responsesVideoRead: boolean;
  responsesToolSearch: boolean;
  responsesApplyPatch: boolean;
  /** Anthropic 原生联网搜索开关（snowcfg.anthropicWebSearch）。 */
  anthropicWebSearch: boolean;
  googleSearch: boolean;
  visionGoogleSearch: boolean;
  visionThinkingEnabled: boolean;
  visionThinkingEffort: string;
  visionMaxTokens: string;
  visionMaxConcurrency: string;
  /** 配置级网络代理 id；空字符串 = 跟随系统启用代理。 */
  proxyId: string;
  configJson: string;
};

export type ApiConfigItem = ApiConfigRecord;
