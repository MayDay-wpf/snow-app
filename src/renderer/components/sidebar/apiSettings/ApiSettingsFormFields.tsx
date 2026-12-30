import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
} from "react";
import { ChevronDown, Eye, EyeOff } from "lucide-react";
import { useI18n } from "../../../i18n";
import { ApiModelCombobox } from "./ApiModelCombobox";
import { ModelParamOverridesField } from "./ModelParamOverridesField";
import { ParamOverrideField } from "./ParamOverrideField";
import { ApiSettingsFieldLabel } from "./ApiSettingsFieldLabel";
import { CustomSelect } from "../../common/CustomSelect";
import { RangeSlider } from "../../common/RangeSlider";
import { RequestMethodIcon } from "./RequestMethodIcon";
import { SettingsPageJumpButton } from "./SettingsPageJumpButton";
import { ProxySettingSelect } from "../proxyBrowserSettings/ProxySettingSelect";
import { SystemPromptSelect } from "./SystemPromptSelect";
import { TokenPresetInput, type TokenPreset } from "./TokenPresetInput";
import {
  DEFAULT_API_BASE_URL,
  DISABLED_STATUS_LABEL,
  ENABLED_STATUS_LABEL,
  REQUEST_METHODS,
} from "./apiSettingsConstants";
import { THINKING_OPTIONS_BY_METHOD } from "../../mainContent/chatInput/constants";
import { ThinkingStrengthMenu } from "../../mainContent/chatInput/ThinkingStrengthMenu";
import {
  ASYNC_COMPRESS_MAX_THRESHOLD_PERCENT,
  AUTO_COMPRESS_THRESHOLD_MAX_PERCENT,
  AUTO_COMPRESS_THRESHOLD_MIN_PERCENT,
  AUTO_COMPRESS_THRESHOLD_STEP_PERCENT,
  calculateAutoCompressThresholdTokens,
  normalizeAutoCompressThresholdPercent,
} from "./autoCompressThreshold";
import {
  TOOL_RESULT_LIMIT_MAX_PERCENT,
  TOOL_RESULT_LIMIT_MIN_PERCENT,
  TOOL_RESULT_LIMIT_STEP_PERCENT,
  normalizeToolResultLimitPercent,
} from "./toolResultLimit";
import { resolveChatFastMode, resolveThinkingValue } from "./apiSettingsUtils";
import type {
  ApiConfigRecord,
  Model,
  ModelLimits,
  SystemPromptItemRecord,
  CustomHeaderSchemeRecord,
} from "../../../../preload";
import { OAuthQuotaPanel } from "../../common/OAuthQuotaPanel";
import type { ApiConfigFormData } from "./types";

type ModelField = "advancedModel" | "basicModel";

// 基于 2026 年主流模型能力整理的数值档位；仅展示规格，不绑定模型名称。
const CONTEXT_TOKEN_PRESETS: TokenPreset[] = [
  { value: "128000", label: "128K" },
  { value: "204800", label: "200K" },
  { value: "262144", label: "256K" },
  { value: "400000", label: "400K" },
  { value: "500000", label: "500K" },
  { value: "1000000", label: "1M" },
  { value: "1048576", label: "1M (1,048,576)" },
  { value: "1050000", label: "1.05M" },
];

const OUTPUT_TOKEN_PRESETS: TokenPreset[] = [
  { value: "16384", label: "16K" },
  { value: "32768", label: "32K" },
  { value: "65536", label: "64K" },
  { value: "128000", label: "128K" },
  { value: "131072", label: "128K (131,072)" },
  { value: "262144", label: "256K" },
  { value: "384000", label: "384K" },
  { value: "500000", label: "500K" },
];

type ApiSettingsFormFieldsProps = {
  data: ApiConfigFormData;
  onChange: (
    field: keyof ApiConfigFormData,
    value: string | boolean | ApiConfigFormData["modelOverrides"],
  ) => void;
  disabled: boolean;
  /** 已保存的配置（编辑时传入），仅 OAuth 档案展示配额。 */
  savedConfig?: ApiConfigRecord | null;
  /** 传入时在系统提示词 / 自定义请求头旁显示设置页直达入口，跳转前调用（如关闭弹窗）。 */
  onSettingsJump?: () => void;
};

export function ApiSettingsFormFields({
  data,
  onChange,
  disabled,
  savedConfig = null,
  onSettingsJump,
}: ApiSettingsFormFieldsProps): React.JSX.Element {
  const { t } = useI18n();
  const [showApiKey, setShowApiKey] = useState(false);
  const [showVisionKey, setShowVisionKey] = useState(false);
  const [isThinkingMenuOpen, setIsThinkingMenuOpen] = useState(false);
  const thinkingMenuRef = useRef<HTMLDivElement | null>(null);
  const [modelOptions, setModelOptions] = useState<Model[]>([]);
  // 记录哪些模型下拉框正在等待加载结果（两个下拉框共享同一份数据源，
  // 只保留一个在途请求，但只有被点击的字段才显示 loading）。
  const [loadingModelFields, setLoadingModelFields] = useState<ModelField[]>(
    [],
  );
  const [modelOptionsError, setModelOptionsError] = useState<string | null>(
    null,
  );
  const [loadedModelOptionsKey, setLoadedModelOptionsKey] = useState<
    string | null
  >(null);
  const [systemPrompts, setSystemPrompts] = useState<SystemPromptItemRecord[]>(
    [],
  );
  const [customHeaderSchemes, setCustomHeaderSchemes] = useState<
    CustomHeaderSchemeRecord[]
  >([]);

  const loadBindingOptions = useCallback(async () => {
    try {
      const [prompts, schemes] = await Promise.all([
        window.snow.listSystemPrompts(),
        window.snow.listCustomHeaderSchemes(),
      ]);
      setSystemPrompts(prompts);
      setCustomHeaderSchemes(schemes);
    } catch {
      // ignore – binding selectors will just show empty option lists
    }
  }, []);

  useEffect(() => {
    void loadBindingOptions();
  }, [loadBindingOptions]);

  // 点击思考强度菜单外部时关闭
  useEffect(() => {
    if (!isThinkingMenuOpen) return;
    const handleMouseDown = (event: MouseEvent): void => {
      if (
        thinkingMenuRef.current &&
        !thinkingMenuRef.current.contains(event.target as Node)
      ) {
        setIsThinkingMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handleMouseDown);
    return () => document.removeEventListener("mousedown", handleMouseDown);
  }, [isThinkingMenuOpen]);

  // When the request method changes, the set of valid thinking-strength options
  // changes with it. If the current value is not among the new method's options,
  // reset it to the default so the menu never shows an invalid selection.
  // Manual custom values are intentionally left untouched: they are only reset
  // when the request method itself switches to one that no longer accepts them.
  const prevRequestMethodRef = useRef(data.requestMethod);
  useEffect(() => {
    const prev = prevRequestMethodRef.current;
    prevRequestMethodRef.current = data.requestMethod;
    if (prev === data.requestMethod) return;
    const resolved = resolveThinkingValue(
      data.thinkingValue,
      data.requestMethod,
    );
    if (resolved !== data.thinkingValue) {
      onChange("thinkingValue", resolved);
    }
  }, [data.requestMethod, data.thinkingValue, onChange]);

  const thinkingOptions =
    THINKING_OPTIONS_BY_METHOD[
      (data.requestMethod || "chat") as keyof typeof THINKING_OPTIONS_BY_METHOD
    ] || THINKING_OPTIONS_BY_METHOD.chat;
  const activeThinkingLabel =
    thinkingOptions.find((option) => option.value === data.thinkingValue)
      ?.label ?? data.thinkingValue;
  const chatFastMode = resolveChatFastMode(data);
  const fastModeOptions = [
    { value: "", label: t("settings.apiResponsesFastModeOff") },
    { value: "fast", label: t("settings.apiResponsesFastModeFast") },
  ];

  // 已保存档案的名称：OAuth 档案由主进程按名读取库内最新 token，不使用编辑框里的旧快照
  const savedProfileName = savedConfig?.profileName;

  const loadModelOptions = useCallback(
    async (field: ModelField, force = false) => {
      const configKey = [
        data.baseUrl.trim(),
        data.baseUrlMode.trim(),
        data.apiKey.trim(),
        data.requestMethod.trim(),
        data.customHeaderSchemeId.trim(),
        data.configJson.trim(),
      ].join("\n");

      if (!force && loadedModelOptionsKey === configKey) {
        return;
      }

      setLoadingModelFields((fields) =>
        fields.includes(field) ? fields : [...fields, field],
      );
      setModelOptionsError(null);

      // 同一份数据源只保留一个在途请求：后点击的字段仅标记 loading，
      // 等待已在途的请求返回后共用结果。
      if (loadingModelFields.length > 0) {
        return;
      }

      try {
        const availableModels = await window.snow.fetchAvailableModelsForConfig(
          {
            baseUrl: data.baseUrl,
            baseUrlMode: data.baseUrlMode,
            apiKey: data.apiKey,
            requestMethod: data.requestMethod,
            customHeaderSchemeId: data.customHeaderSchemeId,
            configJson: data.configJson.trim() || undefined,
            profileName: savedProfileName,
          },
        );
        setModelOptions(availableModels);
        setLoadedModelOptionsKey(configKey);
      } catch (error) {
        setModelOptionsError(
          error instanceof Error
            ? error.message
            : t("chat.loadModelsError", {
                defaultValue: "Failed to load models",
              }),
        );
        setLoadedModelOptionsKey(null);
      } finally {
        setLoadingModelFields([]);
      }
    },
    [
      data.apiKey,
      data.baseUrl,
      data.baseUrlMode,
      data.configJson,
      data.customHeaderSchemeId,
      data.requestMethod,
      loadedModelOptionsKey,
      loadingModelFields,
      savedProfileName,
      t,
    ],
  );

  const handleModelInputFocus = useCallback(
    (field: ModelField) => {
      void loadModelOptions(field);
    },
    [loadModelOptions],
  );

  const handleRetryModelOptions = useCallback(
    (field: ModelField) => {
      void loadModelOptions(field, true);
    },
    [loadModelOptions],
  );

  /** 选中先进模型后，把该模型的上下文 / 输出上限自动填入表单。
   *  只有处于「跟随模型」的字段才会被覆盖；用户填了固定数字的字段保持原值。
   *  followOverride 用于把刚切到跟随态的字段也一并刷新（只处理显式指出的字段）。 */
  const applyModelLimits = useCallback(
    async (
      modelId: string,
      followOverride?: { context?: boolean; maxTokens?: boolean },
    ) => {
      const id = modelId.trim();
      if (!id) {
        return;
      }
      const followContext = followOverride
        ? followOverride.context === true
        : data.maxContextTokensFollowModel;
      const followMaxTokens = followOverride
        ? followOverride.maxTokens === true
        : data.maxTokensFollowModel;
      if (!followContext && !followMaxTokens) {
        return;
      }

      const known = modelOptions.find((model) => model.id === id);
      let limits: ModelLimits | null =
        known && (known.contextLength != null || known.maxOutputTokens != null)
          ? {
              contextLength: known.contextLength ?? null,
              maxOutputTokens: known.maxOutputTokens ?? null,
            }
          : null;

      // 渠道模型清单没带上下文信息时，交给 Rust 查询公共模型规格数据源。
      if (!limits) {
        try {
          limits = await window.snow.resolveModelLimitsForConfig(
            {
              baseUrl: data.baseUrl,
              baseUrlMode: data.baseUrlMode,
              apiKey: data.apiKey,
              requestMethod: data.requestMethod,
              customHeaderSchemeId: data.customHeaderSchemeId,
              configJson: data.configJson.trim() || undefined,
              profileName: savedProfileName,
            },
            id,
          );
        } catch {
          return;
        }
      }

      if (!limits) {
        return;
      }
      // 只覆盖解析到的字段：缺失的来源不能清掉用户手填的值。
      const contextLength =
        limits.contextLength != null && limits.contextLength > 0
          ? limits.contextLength
          : null;
      if (followContext && contextLength != null) {
        onChange("maxContextTokens", String(contextLength));
      }
      // 输出上限必然小于上下文窗口：部分数据源会把整个窗口写进 max_output_tokens，
      // 这种值不能当作“最大输出”自动填入，否则等于把最大上下文抄进输出字段。
      if (
        followMaxTokens &&
        limits.maxOutputTokens != null &&
        limits.maxOutputTokens > 0 &&
        (contextLength == null || limits.maxOutputTokens < contextLength)
      ) {
        onChange("maxTokens", String(limits.maxOutputTokens));
      }
    },
    [
      data.apiKey,
      data.baseUrl,
      data.baseUrlMode,
      data.configJson,
      data.customHeaderSchemeId,
      data.maxContextTokensFollowModel,
      data.maxTokensFollowModel,
      data.requestMethod,
      modelOptions,
      onChange,
      savedProfileName,
    ],
  );

  /** 切换「跟随模型」档位：开启时立即用当前先进模型规格刷新对应字段。 */
  const handleFollowModelChange = useCallback(
    (field: "maxContextTokens" | "maxTokens", mode: "follow" | "manual") => {
      const followField =
        field === "maxContextTokens"
          ? "maxContextTokensFollowModel"
          : "maxTokensFollowModel";
      const follow = mode === "follow";
      onChange(followField, follow);
      if (follow) {
        void applyModelLimits(data.advancedModel, {
          context: field === "maxContextTokens" ? true : undefined,
          maxTokens: field === "maxTokens" ? true : undefined,
        });
      }
    },
    [applyModelLimits, data.advancedModel, onChange],
  );

  const changeField =
    (field: keyof ApiConfigFormData) =>
    (event: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
      const value =
        event.target instanceof HTMLInputElement &&
        event.target.type === "checkbox"
          ? event.target.checked
          : event.target.value;
      onChange(field, value);
    };

  const autoCompressThresholdPercent = normalizeAutoCompressThresholdPercent(
    data.autoCompressThreshold,
  );
  const autoCompressThresholdTokens = calculateAutoCompressThresholdTokens(
    data.maxContextTokens,
    autoCompressThresholdPercent,
  );

  const toolResultLimitPercent = normalizeToolResultLimitPercent(
    data.toolResultTokenLimit,
  );

  const renderRequestMethodOption = (option: {
    value: string;
    label: string;
  }): React.JSX.Element => (
    <span className="request-method-option">
      <RequestMethodIcon method={option.value} />
      <span>{option.label}</span>
    </span>
  );

  const renderModelField = (
    field: ModelField,
    label: string,
    placeholder: string,
  ) => (
    <ApiModelCombobox
      label={label}
      value={data[field]}
      placeholder={placeholder}
      disabled={disabled}
      models={modelOptions}
      isLoading={loadingModelFields.includes(field)}
      error={modelOptionsError}
      hasLoaded={Boolean(loadedModelOptionsKey)}
      showContextWindow
      loadingText={t("settings.loadingModels", {
        defaultValue: "Loading models...",
      })}
      noModelsText={t("chat.noModelsFound", {
        defaultValue: "No models found",
      })}
      retryText={t("common.retry", { defaultValue: "Retry" })}
      // 模型名自由编辑：不自动补/剥 [1M] 标记（请求是否启用 1M 上下文
      // 由独立开关 snowcfg.enable1mContext 决定，不依赖模型名后缀）。
      onChange={(value) => onChange(field, value)}
      onSelectModel={(modelId) => {
        // 上下文 / 输出上限描述的是主对话模型（advancedModel）的窗口。
        if (field === "advancedModel") {
          void applyModelLimits(modelId);
        }
      }}
      onRequestModels={() => handleModelInputFocus(field)}
      onRetry={() => handleRetryModelOptions(field)}
    />
  );

  return (
    <div className="api-settings-form-body">
      <OAuthQuotaPanel config={savedConfig} />
      <div className="api-settings-form-section">
        <strong className="api-settings-form-section-title">
          {t("settings.formBasic", { defaultValue: "Basic" })}
        </strong>
        <div className="api-settings-form-grid">
          <label className="api-settings-field">
            <span>
              {t("settings.apiProfileName", { defaultValue: "Profile name" })}
            </span>
            <input
              value={data.profileName}
              onChange={changeField("profileName")}
              placeholder="openai"
              required
              disabled={disabled}
            />
          </label>
          <label className="api-settings-field">
            <span>
              {t("settings.apiDisplayName", { defaultValue: "Display name" })}
            </span>
            <input
              value={data.displayName}
              onChange={changeField("displayName")}
              placeholder={data.profileName}
              disabled={disabled}
            />
          </label>
          <label className="api-settings-field">
            <ApiSettingsFieldLabel
              hint={t("settings.proxyForServiceInfo", {
                defaultValue:
                  "该配置的请求走指定代理；默认跟随系统启用的代理，系统未启用时直连。",
              })}
            >
              {t("settings.proxyForService", { defaultValue: "网络代理" })}
            </ApiSettingsFieldLabel>
            <ProxySettingSelect
              value={data.proxyId}
              onChange={(value) => onChange("proxyId", value)}
              disabled={disabled}
            />
          </label>
          <label className="api-settings-field">
            <span>
              {t("settings.apiBaseUrlMode", { defaultValue: "Base URL mode" })}
            </span>
            <CustomSelect
              value={data.baseUrlMode}
              options={[
                {
                  value: "auto",
                  label: t("settings.apiBaseUrlModeAuto", {
                    defaultValue: "Auto",
                  }),
                },
                {
                  value: "custom",
                  label: t("settings.apiBaseUrlModeCustom", {
                    defaultValue: "Custom",
                  }),
                },
              ]}
              onChange={(value) => onChange("baseUrlMode", value)}
              disabled={disabled}
            />
          </label>
          <label className="api-settings-field span-2">
            <span>
              {t("settings.apiBaseUrl", { defaultValue: "Base URL" })}
            </span>
            <input
              value={data.baseUrl}
              onChange={changeField("baseUrl")}
              placeholder={DEFAULT_API_BASE_URL}
              disabled={disabled}
            />
          </label>
          <label className="api-settings-field span-2">
            <span>{t("settings.apiKey", { defaultValue: "API key" })}</span>
            <div className="api-settings-password-wrap">
              <input
                value={data.apiKey}
                onChange={changeField("apiKey")}
                placeholder="sk-..."
                type={showApiKey ? "text" : "password"}
                disabled={disabled}
              />
              <button
                type="button"
                className="api-settings-password-toggle"
                onClick={() => setShowApiKey((value) => !value)}
                tabIndex={-1}
              >
                {showApiKey ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
          </label>
          <label className="api-settings-field">
            <span>
              {t("settings.apiRequestMethod", {
                defaultValue: "Request method",
              })}
            </span>
            <CustomSelect
              value={data.requestMethod}
              options={REQUEST_METHODS.map((method) => ({
                value: method,
                label: method,
              }))}
              renderOption={renderRequestMethodOption}
              renderLabel={renderRequestMethodOption}
              onChange={(value) => onChange("requestMethod", value)}
              disabled={disabled}
            />
          </label>
          <label className="api-settings-field">
            <span>
              {t("chat.thinkingStrength", {
                defaultValue: "Thinking strength",
              })}
            </span>
            <div className="thinking-menu-wrap" ref={thinkingMenuRef}>
              <button
                aria-expanded={isThinkingMenuOpen}
                className="thinking-menu-trigger"
                disabled={disabled}
                onClick={() => setIsThinkingMenuOpen((value) => !value)}
                type="button"
              >
                <span>{activeThinkingLabel}</span>
                <ChevronDown size={14} className="thinking-menu-chevron" />
              </button>
              {isThinkingMenuOpen && (
                <div className="model-dropdown drop-down">
                  <ThinkingStrengthMenu
                    open={isThinkingMenuOpen}
                    value={data.thinkingValue}
                    options={thinkingOptions}
                    subtitle={data.requestMethod}
                    onSelect={(value) => onChange("thinkingValue", value)}
                  />
                </div>
              )}
            </div>
          </label>
          {(data.requestMethod === "gemini" ||
            data.requestMethod === "interactions") && (
            <div className="api-settings-field">
              <ApiSettingsFieldLabel
                hint={t("settings.apiGoogleSearchHint", {
                  defaultValue:
                    "When enabled, Gemini chat requests inject the Google Search tool for real-time web grounding.",
                })}
              >
                {t("settings.apiGoogleSearch", {
                  defaultValue: "Google search",
                })}
              </ApiSettingsFieldLabel>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  checked={data.googleSearch}
                  onChange={changeField("googleSearch")}
                  disabled={disabled}
                  hidden
                />
                <span className="toggle-slider" />
                <span>
                  {t(
                    data.googleSearch
                      ? "settings.enabled"
                      : "settings.disabled",
                  )}
                </span>
              </label>
            </div>
          )}
          {data.requestMethod === "anthropic" && (
            <div className="api-settings-field">
              <ApiSettingsFieldLabel
                hint={t("apiSettings.nativeTools.anthropicWebSearchHint")}
              >
                {t("apiSettings.nativeTools.anthropicWebSearch")}
              </ApiSettingsFieldLabel>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  checked={data.anthropicWebSearch}
                  onChange={changeField("anthropicWebSearch")}
                  disabled={disabled}
                  hidden
                />
                <span className="toggle-slider" />
                <span>
                  {t(
                    data.anthropicWebSearch
                      ? "settings.enabled"
                      : "settings.disabled",
                  )}
                </span>
              </label>
            </div>
          )}
          {chatFastMode !== undefined && (
            <label className="api-settings-field">
              <ApiSettingsFieldLabel hint={t("settings.apiChatFastModeHint")}>
                {t("settings.apiChatFastMode")}
              </ApiSettingsFieldLabel>
              <CustomSelect
                value={chatFastMode === "off" ? "" : chatFastMode}
                options={fastModeOptions}
                onChange={(value) => onChange("responsesServiceTier", value)}
                disabled={disabled}
              />
            </label>
          )}
          {data.requestMethod === "responses" && (
            <>
              <label className="api-settings-field">
                <ApiSettingsFieldLabel
                  hint={t("settings.apiResponsesVerbosityHint")}
                >
                  {t("settings.apiResponsesVerbosity")}
                </ApiSettingsFieldLabel>
                <CustomSelect
                  value={data.responsesVerbosity}
                  options={[
                    {
                      value: "",
                      label: t("settings.apiResponsesVerbosityDefault"),
                    },
                    { value: "low", label: "Low" },
                    { value: "medium", label: "Medium" },
                    { value: "high", label: "High" },
                  ]}
                  onChange={(value) => onChange("responsesVerbosity", value)}
                  disabled={disabled}
                />
              </label>
              <label className="api-settings-field">
                <ApiSettingsFieldLabel
                  hint={t("settings.apiResponsesFastModeHint")}
                >
                  {t("settings.apiResponsesFastMode")}
                </ApiSettingsFieldLabel>
                <CustomSelect
                  value={data.responsesServiceTier}
                  options={[
                    ...fastModeOptions,
                    {
                      value: "ultrafast",
                      label: t("settings.apiResponsesFastModeUltrafast"),
                    },
                  ]}
                  onChange={(value) => onChange("responsesServiceTier", value)}
                  disabled={disabled}
                />
              </label>
              <div className="api-settings-field">
                <ApiSettingsFieldLabel
                  hint={t("settings.apiResponsesWebSocketHint")}
                >
                  {t("settings.apiResponsesWebSocket")}
                </ApiSettingsFieldLabel>
                <label className="toggle-switch">
                  <input
                    type="checkbox"
                    checked={data.responsesWebSocket}
                    onChange={changeField("responsesWebSocket")}
                    disabled={disabled}
                    hidden
                  />
                  <span className="toggle-slider" />
                  <span>
                    {t(
                      data.responsesWebSocket
                        ? "settings.enabled"
                        : "settings.disabled",
                    )}
                  </span>
                </label>
              </div>
            </>
          )}
        </div>
      </div>

      {data.requestMethod === "responses" && (
        <div className="api-settings-form-section">
          <strong className="api-settings-form-section-title">
            {t("apiSettings.nativeTools.sectionTitle")}
          </strong>
          <div className="api-settings-form-grid">
            <label className="api-settings-field">
              <ApiSettingsFieldLabel
                hint={t("apiSettings.nativeTools.webSearchHint")}
              >
                {t("apiSettings.nativeTools.webSearch")}
              </ApiSettingsFieldLabel>
              <CustomSelect
                value={data.responsesWebSearch}
                options={[
                  {
                    value: "off",
                    label: t("apiSettings.nativeTools.webSearchOff"),
                  },
                  {
                    value: "cached",
                    label: t("apiSettings.nativeTools.webSearchCached"),
                  },
                  {
                    value: "live",
                    label: t("apiSettings.nativeTools.webSearchLive"),
                  },
                ]}
                onChange={(value) => onChange("responsesWebSearch", value)}
                disabled={disabled}
              />
            </label>
            <div className="api-settings-field">
              <ApiSettingsFieldLabel
                hint={t("apiSettings.nativeTools.imageGenerationHint")}
              >
                {t("apiSettings.nativeTools.imageGeneration")}
              </ApiSettingsFieldLabel>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  checked={data.responsesImageGeneration}
                  onChange={changeField("responsesImageGeneration")}
                  disabled={disabled}
                  hidden
                />
                <span className="toggle-slider" />
                <span>
                  {t(
                    data.responsesImageGeneration
                      ? "settings.enabled"
                      : "settings.disabled",
                  )}
                </span>
              </label>
            </div>
            <div className="api-settings-field">
              <ApiSettingsFieldLabel
                hint={t("apiSettings.nativeTools.videoReadHint")}
              >
                {t("apiSettings.nativeTools.videoRead")}
              </ApiSettingsFieldLabel>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  checked={data.responsesVideoRead}
                  onChange={changeField("responsesVideoRead")}
                  disabled={disabled}
                  hidden
                />
                <span className="toggle-slider" />
                <span>
                  {t(
                    data.responsesVideoRead
                      ? "settings.enabled"
                      : "settings.disabled",
                  )}
                </span>
              </label>
            </div>
            <div className="api-settings-field">
              <ApiSettingsFieldLabel
                hint={t("apiSettings.nativeTools.toolSearchHint")}
              >
                {t("apiSettings.nativeTools.toolSearch")}
              </ApiSettingsFieldLabel>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  checked={data.responsesToolSearch}
                  onChange={changeField("responsesToolSearch")}
                  disabled={disabled}
                  hidden
                />
                <span className="toggle-slider" />
                <span>
                  {t(
                    data.responsesToolSearch
                      ? "settings.enabled"
                      : "settings.disabled",
                  )}
                </span>
              </label>
            </div>
            <div className="api-settings-field">
              <ApiSettingsFieldLabel
                hint={t("apiSettings.nativeTools.applyPatchHint")}
              >
                {t("apiSettings.nativeTools.applyPatch")}
              </ApiSettingsFieldLabel>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  checked={data.responsesApplyPatch}
                  onChange={changeField("responsesApplyPatch")}
                  disabled={disabled}
                  hidden
                />
                <span className="toggle-slider" />
                <span>
                  {t(
                    data.responsesApplyPatch
                      ? "settings.enabled"
                      : "settings.disabled",
                  )}
                </span>
              </label>
            </div>
          </div>
        </div>
      )}

      <div className="api-settings-form-section">
        <strong className="api-settings-form-section-title">
          {t("settings.apiVideoUploadSection", {
            defaultValue: "视频上传",
          })}
        </strong>
        <div className="api-settings-form-grid">
          <div className="api-settings-field">
            <ApiSettingsFieldLabel
              hint={t("settings.apiSupportsVideoHint", {
                defaultValue:
                  "开启后输入框粘贴、拖拽或选择的视频会先上传到指定接口，再在对话中以 video_url 文件引用发送（兼容 KIMI /files 协议，Chat Completions 生效）。",
              })}
            >
              {t("settings.apiSupportsVideo", {
                defaultValue: "支持视频",
              })}
            </ApiSettingsFieldLabel>
            <label className="toggle-switch">
              <input
                type="checkbox"
                checked={data.supportsVideo}
                onChange={changeField("supportsVideo")}
                disabled={disabled}
                hidden
              />
              <span className="toggle-slider" />
              <span>
                {t(
                  data.supportsVideo ? "settings.enabled" : "settings.disabled",
                )}
              </span>
            </label>
          </div>
          {data.supportsVideo && (
            <label className="api-settings-field span-2">
              <ApiSettingsFieldLabel
                hint={t("settings.apiVideoUploadUrlHint", {
                  defaultValue:
                    "完整的 POST 上传接口地址（multipart 字段 file 与 purpose=video，使用当前档案 API Key 鉴权，返回 id 后按 ms://<id> 引用）。",
                })}
              >
                {t("settings.apiVideoUploadUrl", {
                  defaultValue: "视频上传地址",
                })}
              </ApiSettingsFieldLabel>
              <input
                value={data.videoUploadUrl}
                onChange={changeField("videoUploadUrl")}
                placeholder="https://api.moonshot.cn/v1/files"
                type="url"
                required
                disabled={disabled}
              />
            </label>
          )}
        </div>
      </div>

      <div className="api-settings-form-section">
        <strong className="api-settings-form-section-title">
          {t("settings.formPromptHeaders", {
            defaultValue: "Prompt & Headers",
          })}
        </strong>
        <div className="api-settings-form-grid">
          <div className="api-settings-field span-2">
            <div className="api-settings-field-head inline">
              <ApiSettingsFieldLabel
                hint={t("settings.apiSystemPromptsHint", {
                  defaultValue:
                    "Leave empty to inherit global active profile setting.",
                })}
              >
                {t("settings.apiSystemPrompts", {
                  defaultValue: "System prompts",
                })}
              </ApiSettingsFieldLabel>
              {onSettingsJump && (
                <SettingsPageJumpButton
                  view="system-prompt-settings"
                  label={t("settings.apiOpenSystemPromptSettings", {
                    defaultValue: "Manage system prompts",
                  })}
                  disabled={disabled}
                  onBeforeJump={onSettingsJump}
                />
              )}
            </div>
            <SystemPromptSelect
              value={data.systemPromptIdsJson}
              prompts={systemPrompts}
              onChange={(value) => onChange("systemPromptIdsJson", value)}
              disabled={disabled}
            />
          </div>
          <div className="api-settings-field span-2">
            <div className="api-settings-field-head inline">
              <span>
                {t("settings.apiCustomHeaderScheme", {
                  defaultValue: "Custom header scheme",
                })}
              </span>
              {onSettingsJump && (
                <SettingsPageJumpButton
                  view="custom-headers-settings"
                  label={t("settings.apiOpenCustomHeadersSettings", {
                    defaultValue: "Manage custom headers",
                  })}
                  disabled={disabled}
                  onBeforeJump={onSettingsJump}
                />
              )}
            </div>
            <CustomSelect
              value={data.customHeaderSchemeId}
              options={[
                {
                  value: "",
                  label: t("settings.apiHeaderSchemeInherit", {
                    defaultValue: "Inherit global",
                  }),
                },
                {
                  value: "__DISABLED__",
                  label: t("settings.apiHeaderSchemeDisabled", {
                    defaultValue: "Do not use",
                  }),
                },
                ...customHeaderSchemes.map((scheme) => ({
                  value: scheme.schemeId,
                  label: scheme.name || scheme.schemeId,
                })),
              ]}
              onChange={(value) => onChange("customHeaderSchemeId", value)}
              disabled={disabled}
            />
          </div>
        </div>
      </div>

      <div className="api-settings-form-section">
        <strong className="api-settings-form-section-title">
          {t("settings.formModels", { defaultValue: "Models" })}
        </strong>
        <div className="api-settings-form-grid">
          {renderModelField(
            "advancedModel",
            t("settings.apiAdvancedModel", {
              defaultValue: "Advanced model",
            }),
            "gpt-4.1",
          )}
          {renderModelField(
            "basicModel",
            t("settings.apiBasicModel", { defaultValue: "Basic model" }),
            "gpt-4.1-mini",
          )}
          <label className="api-settings-field">
            <ApiSettingsFieldLabel
              hint={t("settings.apiTokenPresetsHint", {
                defaultValue:
                  "Choose a common preset from the input suggestions, or enter a custom value; a typed number stops following the model.",
              })}
            >
              {t("settings.apiMaxContext", {
                defaultValue: "Max context (tokens)",
              })}
            </ApiSettingsFieldLabel>
            <TokenPresetInput
              value={data.maxContextTokens}
              presets={CONTEXT_TOKEN_PRESETS}
              placeholder="e.g. 128000"
              disabled={disabled}
              noMatchText={t("settings.noTokenPresetMatch", {
                defaultValue: "No matching presets",
              })}
              followModel={data.maxContextTokensFollowModel}
              followModelLabel={t("settings.apiTokenFollowModel", {
                defaultValue: "Follow model",
              })}
              followModelHint={t("settings.apiTokenFollowModelHint", {
                defaultValue: "Auto-fill from the selected model",
              })}
              onFollowModelChange={(mode) =>
                handleFollowModelChange("maxContextTokens", mode)
              }
              onChange={(value) => onChange("maxContextTokens", value)}
            />
          </label>
          <label className="api-settings-field">
            <ApiSettingsFieldLabel
              hint={t("settings.apiMaxTokensHint", {
                defaultValue:
                  "Leave empty to omit this parameter from requests.",
              })}
            >
              {t("settings.apiMaxTokens", { defaultValue: "Max tokens" })}
            </ApiSettingsFieldLabel>
            <TokenPresetInput
              value={data.maxTokens}
              presets={OUTPUT_TOKEN_PRESETS}
              placeholder="e.g. 4096"
              disabled={disabled}
              noMatchText={t("settings.noTokenPresetMatch", {
                defaultValue: "No matching presets",
              })}
              followModel={data.maxTokensFollowModel}
              followModelLabel={t("settings.apiTokenFollowModel", {
                defaultValue: "Follow model",
              })}
              followModelHint={t("settings.apiTokenFollowModelHint", {
                defaultValue: "Auto-fill from the selected model",
              })}
              onFollowModelChange={(mode) =>
                handleFollowModelChange("maxTokens", mode)
              }
              onChange={(value) => onChange("maxTokens", value)}
            />
          </label>
          {data.requestMethod === "anthropic" && (
            <div className="api-settings-field">
              <ApiSettingsFieldLabel
                hint={t("settings.apiOneMContextHint", {
                  defaultValue:
                    "When enabled, all Anthropic requests send the context-1m beta header to declare 1M-token context support (for Anthropic and compatible gateways/proxies).",
                })}
              >
                {t("settings.apiOneMContext", {
                  defaultValue: "1M context",
                })}
              </ApiSettingsFieldLabel>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  checked={data.oneMContext}
                  onChange={(event) =>
                    onChange("oneMContext", event.target.checked)
                  }
                  disabled={disabled}
                  hidden
                />
                <span className="toggle-slider" />
                <span>
                  {t(
                    data.oneMContext ? "settings.enabled" : "settings.disabled",
                  )}
                </span>
              </label>
            </div>
          )}
          {data.requestMethod === "anthropic" && (
            <label className="api-settings-field">
              <ApiSettingsFieldLabel
                hint={t("settings.apiAnthropicCacheTtlHint", {
                  defaultValue:
                    "TTL of cache_control breakpoints. 1 hour costs more on cache writes but suits long idle gaps between turns.",
                })}
              >
                {t("settings.apiAnthropicCacheTtl", {
                  defaultValue: "Prompt cache TTL",
                })}
              </ApiSettingsFieldLabel>
              <CustomSelect
                value={data.anthropicCacheTtl}
                options={[
                  {
                    value: "5m",
                    label: t("settings.apiAnthropicCacheTtl5m", {
                      defaultValue: "5 minutes",
                    }),
                  },
                  {
                    value: "1h",
                    label: t("settings.apiAnthropicCacheTtl1h", {
                      defaultValue: "1 hour",
                    }),
                  },
                ]}
                onChange={(value) => onChange("anthropicCacheTtl", value)}
                disabled={disabled}
              />
            </label>
          )}
          {data.requestMethod === "anthropic" && (
            <label className="api-settings-field">
              <ApiSettingsFieldLabel
                hint={t("settings.apiAnthropicFastModeHint")}
              >
                {t("settings.apiAnthropicFastMode")}
              </ApiSettingsFieldLabel>
              <CustomSelect
                value={data.responsesServiceTier ? "fast" : ""}
                options={[
                  { value: "", label: t("settings.apiAnthropicFastModeOff") },
                  {
                    value: "fast",
                    label: t("settings.apiAnthropicFastModeFast"),
                  },
                ]}
                onChange={(value) => onChange("responsesServiceTier", value)}
                disabled={disabled}
              />
            </label>
          )}
        </div>
      </div>

      <ModelParamOverridesField
        rows={data.modelOverrides}
        onChange={(rows) => onChange("modelOverrides", rows)}
        disabled={disabled}
        config={{
          baseUrl: data.baseUrl,
          baseUrlMode: data.baseUrlMode,
          apiKey: data.apiKey,
          requestMethod: data.requestMethod,
          customHeaderSchemeId: data.customHeaderSchemeId,
          configJson: data.configJson.trim() || undefined,
          profileName: savedProfileName,
        }}
        models={modelOptions}
        isLoadingModels={loadingModelFields.includes("advancedModel")}
        modelOptionsError={modelOptionsError}
        hasLoadedModels={Boolean(loadedModelOptionsKey)}
        preferredModel={data.advancedModel}
        onRequestModels={() => void loadModelOptions("advancedModel")}
        onRetryModels={() => void loadModelOptions("advancedModel", true)}
      />

      <ParamOverrideField
        value={data.paramOverride}
        onChange={(value) => onChange("paramOverride", value)}
        disabled={disabled}
      />

      <div className="api-settings-form-section">
        <div className="api-settings-form-section-header">
          <strong className="api-settings-form-section-title">
            {t("settings.formVision", { defaultValue: "Vision" })}
          </strong>
          <label className="toggle-switch">
            <input
              type="checkbox"
              checked={data.supportsVision}
              onChange={changeField("supportsVision")}
              disabled={disabled}
              hidden
            />
            <span className="toggle-slider" />
            <span>
              {t("settings.apiSupportsVision", {
                defaultValue: "Supports vision",
              })}
            </span>
          </label>
        </div>
        {!data.supportsVision && (
          <div className="api-settings-form-grid">
            <label className="api-settings-field span-2">
              <span>
                {t("settings.apiVisionBaseUrl", {
                  defaultValue: "Vision Base URL",
                })}
              </span>
              <input
                value={data.visionBaseUrl}
                onChange={changeField("visionBaseUrl")}
                placeholder={DEFAULT_API_BASE_URL}
                disabled={disabled}
              />
            </label>
            <label className="api-settings-field span-2">
              <span>
                {t("settings.apiVisionApiKey", {
                  defaultValue: "Vision API key",
                })}
              </span>
              <div className="api-settings-password-wrap">
                <input
                  value={data.visionApiKey}
                  onChange={changeField("visionApiKey")}
                  placeholder="sk-..."
                  type={showVisionKey ? "text" : "password"}
                  disabled={disabled}
                />
                <button
                  type="button"
                  className="api-settings-password-toggle"
                  onClick={() => setShowVisionKey((value) => !value)}
                  tabIndex={-1}
                >
                  {showVisionKey ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
            </label>
            <label className="api-settings-field">
              <span>
                {t("settings.apiVisionRequestMethod", {
                  defaultValue: "Vision method",
                })}
              </span>
              <CustomSelect
                value={data.visionRequestMethod}
                options={REQUEST_METHODS.map((method) => ({
                  value: method,
                  label: method,
                }))}
                onChange={(value) => onChange("visionRequestMethod", value)}
                disabled={disabled}
              />
            </label>
            <label className="api-settings-field">
              <span>
                {t("settings.apiVisionModel", { defaultValue: "Vision model" })}
              </span>
              <input
                value={data.visionModel}
                onChange={changeField("visionModel")}
                placeholder="gpt-4.1"
                disabled={disabled}
              />
            </label>
            <label className="api-settings-field">
              <ApiSettingsFieldLabel
                hint={t("settings.apiVisionMaxTokensHint", {
                  defaultValue:
                    "Maximum output tokens for image descriptions. Defaults to 4096 when empty.",
                })}
              >
                {t("settings.apiVisionMaxTokens", {
                  defaultValue: "Max output tokens",
                })}
              </ApiSettingsFieldLabel>
              <input
                value={data.visionMaxTokens}
                onChange={changeField("visionMaxTokens")}
                placeholder="4096"
                type="number"
                min={256}
                disabled={disabled}
              />
            </label>
            <label className="api-settings-field">
              <ApiSettingsFieldLabel
                hint={t("settings.apiVisionMaxConcurrencyHint", {
                  defaultValue:
                    "Maximum number of images analyzed in parallel when describing attachments. Defaults to 8 when empty (1-8).",
                })}
              >
                {t("settings.apiVisionMaxConcurrency", {
                  defaultValue: "Max concurrent analyses",
                })}
              </ApiSettingsFieldLabel>
              <input
                value={data.visionMaxConcurrency}
                onChange={changeField("visionMaxConcurrency")}
                placeholder="8"
                type="number"
                min={1}
                max={8}
                disabled={disabled}
              />
            </label>
            {data.visionRequestMethod === "gemini" && (
              <div className="api-settings-field">
                <ApiSettingsFieldLabel
                  hint={t("settings.apiGoogleSearchHint", {
                    defaultValue:
                      "When enabled, Gemini requests inject the Google Search tool (native Gemini grounding) for real-time web information.",
                  })}
                >
                  {t("settings.apiGoogleSearch", {
                    defaultValue: "Google search",
                  })}
                </ApiSettingsFieldLabel>
                <label className="toggle-switch">
                  <input
                    type="checkbox"
                    checked={data.visionGoogleSearch}
                    onChange={changeField("visionGoogleSearch")}
                    disabled={disabled}
                    hidden
                  />
                  <span className="toggle-slider" />
                  <span>
                    {t(
                      data.visionGoogleSearch
                        ? "settings.enabled"
                        : "settings.disabled",
                    )}
                  </span>
                </label>
              </div>
            )}
            <div className="api-settings-field">
              <ApiSettingsFieldLabel
                hint={t("settings.apiVisionThinkingHint", {
                  defaultValue:
                    "Disabled by default for speed. When disabled, Gemini requests explicitly set thinking budget to 0; Anthropic is always non-thinking.",
                })}
              >
                {t("settings.apiVisionThinking", {
                  defaultValue: "Thinking",
                })}
              </ApiSettingsFieldLabel>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  checked={data.visionThinkingEnabled}
                  onChange={changeField("visionThinkingEnabled")}
                  disabled={disabled}
                  hidden
                />
                <span className="toggle-slider" />
                <span>
                  {t(
                    data.visionThinkingEnabled
                      ? "settings.enabled"
                      : "settings.disabled",
                  )}
                </span>
              </label>
            </div>
            {data.visionThinkingEnabled &&
              (data.visionRequestMethod === "chat" ||
                data.visionRequestMethod === "responses") && (
                <label className="api-settings-field">
                  <span>
                    {t("settings.apiVisionThinkingEffort", {
                      defaultValue: "Thinking effort",
                    })}
                  </span>
                  <CustomSelect
                    value={data.visionThinkingEffort || "medium"}
                    options={(
                      THINKING_OPTIONS_BY_METHOD[
                        (data.visionRequestMethod ||
                          "chat") as keyof typeof THINKING_OPTIONS_BY_METHOD
                      ] || THINKING_OPTIONS_BY_METHOD.chat
                    )
                      .filter((option) => option.value !== "none")
                      .map((option) => ({
                        value: option.value,
                        label: option.label,
                      }))}
                    onChange={(value) =>
                      onChange("visionThinkingEffort", value)
                    }
                    disabled={disabled}
                  />
                </label>
              )}
          </div>
        )}
      </div>

      <div className="api-settings-form-section">
        <strong className="api-settings-form-section-title">
          {t("settings.formRuntime", { defaultValue: "Runtime" })}
        </strong>
        <div className="api-settings-form-grid">
          <label className="api-settings-field">
            <span>
              {t("settings.apiStreamIdleTimeout", {
                defaultValue: "Stream idle timeout (s)",
              })}
            </span>
            <input
              value={data.streamIdleTimeoutSec}
              onChange={changeField("streamIdleTimeoutSec")}
              placeholder="e.g. 60"
              type="number"
              min={0}
              disabled={disabled}
            />
          </label>
          <label className="api-settings-field">
            <span>
              {t("settings.apiMaxRetries", {
                defaultValue: "Max retries",
              })}
            </span>
            <input
              value={data.maxRetries}
              onChange={changeField("maxRetries")}
              placeholder="5"
              type="number"
              min={0}
              max={20}
              disabled={disabled}
            />
          </label>
          <label className="api-settings-field">
            <ApiSettingsFieldLabel
              hint={t("settings.apiRetryBaseDelayMsHint", {
                defaultValue:
                  "Set 0 for exponential backoff; above 0 waits a fixed interval",
              })}
            >
              {t("settings.apiRetryBaseDelayMs", {
                defaultValue: "Retry delay (ms)",
              })}
            </ApiSettingsFieldLabel>
            <input
              value={data.retryBaseDelayMs}
              onChange={changeField("retryBaseDelayMs")}
              placeholder="e.g. 3000"
              type="number"
              min={0}
              max={60000}
              disabled={disabled}
            />
          </label>
          <label className="api-settings-field">
            <span>
              {t("settings.apiPartialRetryMaxChars", {
                defaultValue: "Partial keep threshold (chars)",
              })}
            </span>
            <input
              value={data.partialRetryMaxChars}
              onChange={changeField("partialRetryMaxChars")}
              placeholder="1000"
              type="number"
              min={0}
              disabled={disabled}
            />
          </label>
          <div className="api-settings-field api-settings-auto-compress-field">
            <RangeSlider
              label={
                <ApiSettingsFieldLabel
                  hint={t("settings.apiToolResultTokenLimitHint", {
                    defaultValue:
                      "Limits each text tool result to this percentage of the model context. Image results and image reads are not limited.",
                  })}
                >
                  {t("settings.apiToolResultTokenLimit", {
                    defaultValue: "Tool result limit",
                  })}
                </ApiSettingsFieldLabel>
              }
              value={toolResultLimitPercent}
              min={TOOL_RESULT_LIMIT_MIN_PERCENT}
              max={TOOL_RESULT_LIMIT_MAX_PERCENT}
              step={TOOL_RESULT_LIMIT_STEP_PERCENT}
              disabled={disabled}
              formatValue={(value) => `${value}%`}
              onChange={(value) =>
                onChange("toolResultTokenLimit", String(value))
              }
            />
          </div>
          <div className="api-settings-field api-settings-auto-compress-field">
            <RangeSlider
              label={
                <ApiSettingsFieldLabel
                  hint={
                    autoCompressThresholdTokens == null
                      ? t("settings.apiAutoCompressThresholdNeedMaxContext", {
                          defaultValue:
                            "Set max context first to calculate the token threshold.",
                        })
                      : t("settings.apiAutoCompressThresholdCalculated", {
                          defaultValue: "Calculated threshold: {tokens} tokens",
                        }).replace(
                          "{tokens}",
                          String(autoCompressThresholdTokens),
                        )
                  }
                >
                  {t("settings.apiAutoCompressThreshold", {
                    defaultValue: "Auto compress threshold",
                  })}
                </ApiSettingsFieldLabel>
              }
              headerAside={
                <label className="toggle-switch">
                  <input
                    type="checkbox"
                    checked={data.enableAutoCompress}
                    onChange={changeField("enableAutoCompress")}
                    disabled={disabled}
                    hidden
                  />
                  <span className="toggle-slider" />
                  <span>
                    {data.enableAutoCompress
                      ? t("settings.active", {
                          defaultValue: ENABLED_STATUS_LABEL,
                        })
                      : t("settings.inactive", {
                          defaultValue: DISABLED_STATUS_LABEL,
                        })}
                  </span>
                </label>
              }
              value={autoCompressThresholdPercent}
              min={AUTO_COMPRESS_THRESHOLD_MIN_PERCENT}
              max={AUTO_COMPRESS_THRESHOLD_MAX_PERCENT}
              step={AUTO_COMPRESS_THRESHOLD_STEP_PERCENT}
              disabled={disabled || !data.enableAutoCompress}
              formatValue={(value) => `${value}%`}
              onChange={(value) =>
                onChange("autoCompressThreshold", String(value))
              }
            />
          </div>
          {autoCompressThresholdPercent <=
          ASYNC_COMPRESS_MAX_THRESHOLD_PERCENT ? (
            <div className="api-settings-field">
              <ApiSettingsFieldLabel
                hint={t("settings.apiAsyncCompressHint", {
                  defaultValue:
                    "Compaction runs in the background while the AI keeps working; the request switches to the compacted context once it finishes.",
                })}
              >
                {t("settings.apiAsyncCompress", {
                  defaultValue: "Async compress",
                })}
              </ApiSettingsFieldLabel>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  checked={data.asyncCompress}
                  onChange={changeField("asyncCompress")}
                  disabled={disabled || !data.enableAutoCompress}
                  hidden
                />
                <span className="toggle-slider" />
                <span>
                  {data.asyncCompress
                    ? t("settings.active", {
                        defaultValue: ENABLED_STATUS_LABEL,
                      })
                    : t("settings.inactive", {
                        defaultValue: DISABLED_STATUS_LABEL,
                      })}
                </span>
              </label>
            </div>
          ) : null}
          <label className="api-settings-field">
            <span>
              {t("settings.apiSetActive", { defaultValue: "Enable profile" })}
            </span>
            <label className="toggle-switch">
              <input
                type="checkbox"
                checked={data.isActive}
                onChange={changeField("isActive")}
                disabled={disabled}
                hidden
              />
              <span className="toggle-slider" />
              <span>
                {data.isActive
                  ? t("settings.active", { defaultValue: ENABLED_STATUS_LABEL })
                  : t("settings.inactive", {
                      defaultValue: DISABLED_STATUS_LABEL,
                    })}
              </span>
            </label>
          </label>
        </div>
      </div>
    </div>
  );
}
