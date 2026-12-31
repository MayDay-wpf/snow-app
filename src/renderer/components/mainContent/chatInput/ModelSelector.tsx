import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleOff,
  FileDiff,
  Globe,
  GlobeLock,
  GripVertical,
  Image as ImageIcon,
  Keyboard,
  Loader2,
  Pencil,
  Pin,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  SlidersHorizontal,
  Video,
  X,
  Zap,
} from "lucide-react";
import {
  createDefaultResponsesNativeToolsConfig,
  type WebSearchMode,
} from "../../../../shared/nativeTools";
import { supportsFastMode } from "../../../../shared/fastMode";
import { supportsNativeWebSearchToggle } from "./configThinking";
import { ModelBrandIcon } from "../../common/ModelBrandIcon";
import { DoubleZapIcon } from "../../common/DoubleZapIcon";
import { Tooltip } from "../../common/Tooltip";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { RefObject } from "react";
import { useI18n } from "../../../i18n";
import { OAuthQuotaPanel, useQuotaRefresh } from "../../common/OAuthQuotaPanel";
import { ThinkingStrengthMenu } from "./ThinkingStrengthMenu";
import { getThinkingGradient, getThinkingTint } from "./thinkingIcons";
import { useDropdownDirection } from "./useDropdownDirection";
import { useAnchoredPortalPosition } from "./useAnchoredPortalPosition";
import type { MainContentView } from "../types";
import type { ChatInputActions, ChatInputState } from "./types";
import { ApiSettingsEditModal } from "../../sidebar/apiSettings/ApiSettingsEditModal";
import {
  orderApiConfigsByName,
  useApiConfigReorder,
} from "../../sidebar/apiSettings/apiConfigReorder";
import type { ApiConfigRecord } from "../../../../preload";
import { formatContextWindow } from "../../../utils/formatTokens";

type ModelSelectorProps = Pick<
  ChatInputState,
  | "apiConfigs"
  | "selectedApiProfile"
  | "modelMenuView"
  | "models"
  | "selectedModel"
  | "displayModel"
  | "isLoadingModels"
  | "modelError"
  | "isModelMenuOpen"
  | "isManualMode"
  | "manualValue"
  | "runtimeApiConfig"
  | "requestMethod"
  | "thinkingOptions"
  | "thinkingValue"
  | "thinkingLabel"
  | "ActiveThinkingIcon"
  | "isLoadingApiConfig"
  | "thinkingError"
  | "responsesFastMode"
  | "fastModeError"
  | "responsesNativeToolsConfig"
  | "responsesNativeToolsOverride"
  | "effectiveWebSearchEnabled"
  | "labels"
  | "isStreaming"
> &
  Pick<
    ChatInputActions,
    | "setManualValue"
    | "setIsManualMode"
    | "setModelMenuView"
    | "handleSelectModel"
    | "handleOpenManualMode"
    | "handleConfirmManualModel"
    | "handleManualKeyDown"
    | "handleRetryFetchModels"
    | "handleApiConfigSaved"
    | "handleToggleModelMenu"
    | "handleSelectApiProfile"
    | "handleSelectThinking"
    | "handleSelectResponsesFastMode"
    | "handleToggleNativeWebSearch"
    | "handleUpdateResponsesNativeToolsOverride"
    | "handleResetResponsesNativeToolsOverride"
  > & {
    dropdownRef: RefObject<HTMLDivElement | null>;
    onNavigateToView?: (view: MainContentView) => void;
  };

export const ModelSelector = ({
  apiConfigs,
  selectedApiProfile,
  modelMenuView,
  models,
  selectedModel,
  displayModel,
  isLoadingModels,
  modelError,
  isModelMenuOpen,
  isManualMode,
  manualValue,
  runtimeApiConfig,
  requestMethod,
  thinkingOptions,
  thinkingValue,
  thinkingLabel,
  ActiveThinkingIcon,
  isLoadingApiConfig,
  thinkingError,
  responsesFastMode,
  fastModeError,
  responsesNativeToolsConfig,
  responsesNativeToolsOverride,
  effectiveWebSearchEnabled,
  labels,
  isStreaming,
  dropdownRef,
  setManualValue,
  setIsManualMode,
  setModelMenuView,
  handleSelectModel,
  handleOpenManualMode,
  handleConfirmManualModel,
  handleManualKeyDown,
  handleRetryFetchModels,
  handleApiConfigSaved,
  handleToggleModelMenu,
  handleSelectApiProfile,
  handleSelectThinking,
  handleSelectResponsesFastMode,
  handleToggleNativeWebSearch,
  handleUpdateResponsesNativeToolsOverride,
  handleResetResponsesNativeToolsOverride,
  onNavigateToView,
}: ModelSelectorProps): React.JSX.Element => {
  const { t } = useI18n();
  // 思考强度按档位取进度条同色
  const thinkingTintStyle = useMemo(() => {
    if (thinkingError || isLoadingApiConfig) {
      return undefined;
    }
    const tint = getThinkingTint(thinkingOptions, thinkingValue);
    return tint ? { color: tint } : undefined;
  }, [isLoadingApiConfig, thinkingError, thinkingOptions, thinkingValue]);
  const thinkingLabelStyle = useMemo(() => {
    if (thinkingError || isLoadingApiConfig) {
      return undefined;
    }
    const gradient = getThinkingGradient(thinkingOptions, thinkingValue);
    return gradient ? { backgroundImage: gradient } : undefined;
  }, [isLoadingApiConfig, thinkingError, thinkingOptions, thinkingValue]);
  const [modelSearchQuery, setModelSearchQuery] = useState("");
  const [apiProfileSearchQuery, setApiProfileSearchQuery] = useState("");
  // 键盘导航高亮索引（-1 = 未高亮）
  const [modelActiveIndex, setModelActiveIndex] = useState(-1);
  const [apiProfileActiveIndex, setApiProfileActiveIndex] = useState(-1);
  const modelListRef = useRef<HTMLDivElement | null>(null);
  const apiProfileListRef = useRef<HTMLDivElement | null>(null);
  const modelDropdownDir = useDropdownDirection(dropdownRef, isModelMenuOpen);
  const [isMenuClosing, setIsMenuClosing] = useState(false);
  const [prevMenuOpen, setPrevMenuOpen] = useState(isModelMenuOpen);
  const [lastMenuView, setLastMenuView] = useState(modelMenuView);

  if (isModelMenuOpen !== prevMenuOpen) {
    setPrevMenuOpen(isModelMenuOpen);
    setIsMenuClosing(!isModelMenuOpen);
  }

  useEffect(() => {
    if (!isMenuClosing) {
      return;
    }
    const timer = window.setTimeout(() => setIsMenuClosing(false), 160);
    return () => window.clearTimeout(timer);
  }, [isMenuClosing]);

  useEffect(() => {
    if (isModelMenuOpen) {
      setLastMenuView(modelMenuView);
    }
  }, [isModelMenuOpen, modelMenuView]);

  const showFastMode = supportsFastMode(requestMethod, selectedModel);
  const currentView = isModelMenuOpen ? modelMenuView : lastMenuView;
  const displayView =
    currentView === "fastMode" && !showFastMode ? "root" : currentView;
  const panelRef = useRef<HTMLDivElement>(null);
  const dropdownPosition = useAnchoredPortalPosition(dropdownRef, panelRef, {
    open: isModelMenuOpen || isMenuClosing,
    align: "right",
    placement: modelDropdownDir,
    gap: 6,
    recomputeKey: `${displayView}-${isMenuClosing}`,
  });
  const menuHidden = !isModelMenuOpen && !isMenuClosing;

  // 在渠道菜单内直接编辑配置后，用最新列表覆盖 props（props 仅在会话切换时刷新）
  const [apiConfigsOverride, setApiConfigsOverride] = useState<
    ApiConfigRecord[] | null
  >(null);
  const [editingApiConfig, setEditingApiConfig] =
    useState<ApiConfigRecord | null>(null);
  // 正在切换为默认启用配置的渠道名（图钉按钮的进行中状态）
  const [pendingDefaultProfile, setPendingDefaultProfile] = useState<
    string | null
  >(null);
  useEffect(() => {
    setApiConfigsOverride(null);
  }, [apiConfigs]);
  const effectiveApiConfigs = apiConfigsOverride ?? apiConfigs;
  const selectedApiConfig =
    effectiveApiConfigs.find(
      (config) => config.profileName === selectedApiProfile,
    ) ?? null;
  const quotaRefresh = useQuotaRefresh(selectedApiConfig);

  useEffect(() => {
    if (menuHidden || displayView !== "model") {
      setModelSearchQuery("");
      setModelActiveIndex(-1);
    }
    if (menuHidden || displayView !== "apiProfile") {
      setApiProfileSearchQuery("");
      setApiProfileActiveIndex(-1);
    }
  }, [menuHidden, displayView]);

  // 进入模型/渠道视图时，把键盘高亮定位到当前选中项
  useEffect(() => {
    if (!isModelMenuOpen || modelMenuView !== "model" || isManualMode) {
      return;
    }
    const index = models.findIndex((model) => model.id === selectedModel);
    setModelActiveIndex(index >= 0 ? index : 0);
  }, [isModelMenuOpen, modelMenuView, isManualMode, models, selectedModel]);

  // 进入渠道视图时把键盘高亮定位到当前选中项；
  // 视图已打开时列表变化（如拖拽排序）不再打断用户当前的高亮位置。
  const apiProfileViewEnteredRef = useRef(false);
  useEffect(() => {
    if (!isModelMenuOpen || modelMenuView !== "apiProfile") {
      apiProfileViewEnteredRef.current = false;
      return;
    }
    if (apiProfileViewEnteredRef.current) {
      return;
    }
    apiProfileViewEnteredRef.current = true;
    const index = effectiveApiConfigs.findIndex(
      (config) => config.profileName === selectedApiProfile,
    );
    setApiProfileActiveIndex(index >= 0 ? index : 0);
  }, [isModelMenuOpen, modelMenuView, effectiveApiConfigs, selectedApiProfile]);

  // 键盘导航：↑↓/Home/End 移动高亮，Enter 选中高亮项
  const handleDropdownKeyDown = (
    event: React.KeyboardEvent<HTMLDivElement>,
  ): void => {
    if (event.nativeEvent.isComposing) {
      return;
    }
    const isModelList = modelMenuView === "model" && !isManualMode;
    const isProfileList = modelMenuView === "apiProfile";
    if (!isModelList && !isProfileList) {
      return;
    }

    const list = isModelList ? filteredModels : filteredApiConfigs;
    const activeIndex = isModelList ? modelActiveIndex : apiProfileActiveIndex;
    const setActiveIndex = isModelList
      ? setModelActiveIndex
      : setApiProfileActiveIndex;
    if (list.length === 0 || (isModelList && isLoadingModels)) {
      return;
    }

    // 焦点在返回/刷新/手动输入等操作按钮上时，Enter 交给原生按钮行为
    const isActionButton = !!(event.target as HTMLElement).closest(
      ".model-menu-back, .model-dropdown-action, .model-dropdown-retry, .model-dropdown-edit-btn, .model-dropdown-pin-btn",
    );

    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        setActiveIndex((index) => (index + 1) % list.length);
        break;
      case "ArrowUp":
        event.preventDefault();
        setActiveIndex((index) =>
          index < 0 ? list.length - 1 : (index - 1 + list.length) % list.length,
        );
        break;
      case "Home":
        event.preventDefault();
        setActiveIndex(0);
        break;
      case "End":
        event.preventDefault();
        setActiveIndex(list.length - 1);
        break;
      case "Enter": {
        if (isActionButton) {
          return;
        }
        const index = activeIndex >= 0 ? activeIndex : 0;
        const item = list[index];
        if (!item) {
          return;
        }
        event.preventDefault();
        if (isModelList) {
          void handleSelectModel(item.id);
        } else {
          void handleSelectApiProfile(
            "profileName" in item ? item.profileName : "",
          );
        }
        break;
      }
    }
  };

  const filteredModels = useMemo(() => {
    const query = modelSearchQuery.trim().toLowerCase();
    if (!query) {
      return models;
    }
    return models.filter(
      (model) =>
        model.id.toLowerCase().includes(query) ||
        model.ownedBy.toLowerCase().includes(query),
    );
  }, [models, modelSearchQuery]);

  const filteredApiConfigs = useMemo(() => {
    const query = apiProfileSearchQuery.trim().toLowerCase();
    if (!query) {
      return effectiveApiConfigs;
    }
    // 供应商名称命中优先于仅模型命中，同级保持原有排序（sort 稳定）。
    const rankApiConfig = (config: ApiConfigRecord): number => {
      if (
        config.displayName.toLowerCase().includes(query) ||
        config.profileName.toLowerCase().includes(query)
      ) {
        return 0;
      }
      if (
        (config.advancedModel || "").toLowerCase().includes(query) ||
        (config.basicModel || "").toLowerCase().includes(query)
      ) {
        return 1;
      }
      return -1;
    };
    return effectiveApiConfigs
      .map((config) => ({ config, rank: rankApiConfig(config) }))
      .filter((entry) => entry.rank >= 0)
      .sort((a, b) => a.rank - b.rank)
      .map((entry) => entry.config);
  }, [effectiveApiConfigs, apiProfileSearchQuery]);

  const apiConfigNames = useMemo(
    () => effectiveApiConfigs.map((config) => config.profileName),
    [effectiveApiConfigs],
  );
  const apiConfigVisibleNames = useMemo(
    () => filteredApiConfigs.map((config) => config.profileName),
    [filteredApiConfigs],
  );

  // 渠道列表排序：本地先按新顺序即时反馈，落库后以 Rust 返回的列表为准。
  const handleReorderApiConfigs = (orderedNames: string[]): void => {
    const base = apiConfigsOverride ?? apiConfigs;
    setApiConfigsOverride(orderApiConfigsByName(base, orderedNames));
    void window.snow
      .reorderApiConfigs(orderedNames)
      .then((list) => setApiConfigsOverride(list))
      .catch(() => setApiConfigsOverride(null));
  };

  const apiConfigReorder = useApiConfigReorder({
    allNames: apiConfigNames,
    visibleNames: apiConfigVisibleNames,
    onReorder: handleReorderApiConfigs,
  });

  // 图钉：把该渠道切换为全局默认启用配置（isActive 由 Rust 保证唯一）。
  const handleSetDefaultApiProfile = async (
    config: ApiConfigRecord,
  ): Promise<void> => {
    if (config.isActive || pendingDefaultProfile !== null) {
      return;
    }
    setPendingDefaultProfile(config.profileName);
    try {
      const list = await window.snow.upsertApiConfig({
        ...config,
        isActive: true,
        // 空字符串表示沿用库里已有的密钥，避免把密钥回写覆盖。
        apiKey: "",
        visionApiKey: "",
      });
      setApiConfigsOverride(list);
    } catch {
      // 切换失败（如未配置模型）时保持原默认启用配置不变。
    } finally {
      setPendingDefaultProfile(null);
    }
  };

  // 过滤结果变化时收敛索引，避免越界
  useEffect(() => {
    setModelActiveIndex((index) =>
      filteredModels.length === 0
        ? -1
        : Math.min(index, filteredModels.length - 1),
    );
  }, [filteredModels]);

  useEffect(() => {
    setApiProfileActiveIndex((index) =>
      filteredApiConfigs.length === 0
        ? -1
        : Math.min(index, filteredApiConfigs.length - 1),
    );
  }, [filteredApiConfigs]);

  // 高亮项滚动进入可视区域
  useEffect(() => {
    if (modelMenuView === "model" && modelActiveIndex >= 0) {
      const items = modelListRef.current?.querySelectorAll<HTMLElement>(
        ".model-dropdown-item",
      );
      items?.[modelActiveIndex]?.scrollIntoView({ block: "nearest" });
    }
    if (modelMenuView === "apiProfile" && apiProfileActiveIndex >= 0) {
      const items = apiProfileListRef.current?.querySelectorAll<HTMLElement>(
        ".model-dropdown-item",
      );
      items?.[apiProfileActiveIndex]?.scrollIntoView({ block: "nearest" });
    }
  }, [
    modelActiveIndex,
    apiProfileActiveIndex,
    modelMenuView,
    filteredModels,
    filteredApiConfigs,
  ]);

  const fastModeOptions = useMemo(
    () => [
      { value: "off", label: t("chat.fastModeOff"), icon: CircleOff },
      { value: "fast", label: t("chat.fastModeFast"), icon: Zap },
      ...(requestMethod === "responses"
        ? [
            {
              value: "ultrafast",
              label: t("chat.fastModeUltrafast"),
              icon: DoubleZapIcon,
            },
          ]
        : []),
    ],
    [requestMethod, t],
  );
  const fastModeHint =
    requestMethod === "chat"
      ? t("settings.apiChatFastModeHint")
      : requestMethod === "anthropic"
        ? t("chat.fastModeHintAnthropic")
        : t("chat.fastModeHint");
  const activeFastModeOption = fastModeOptions.find(
    (option) => option.value === responsesFastMode,
  );
  const activeFastModeLabel = activeFastModeOption?.label ?? responsesFastMode;
  const ActiveFastModeIcon = activeFastModeOption?.icon ?? Zap;

  const effectiveNativeTools =
    responsesNativeToolsConfig ?? createDefaultResponsesNativeToolsConfig();
  const supportsWebSearch = supportsNativeWebSearchToggle(requestMethod);
  const hasNativeToolsOverride =
    responsesNativeToolsOverride !== null &&
    responsesNativeToolsOverride !== undefined;
  const isCachedWebSearch =
    requestMethod === "responses" &&
    effectiveNativeTools.webSearch === "cached";
  const activeNativeToolsCount =
    (effectiveNativeTools.webSearch !== "off" ? 1 : 0) +
    (effectiveNativeTools.imageGeneration ? 1 : 0) +
    (effectiveNativeTools.videoRead ? 1 : 0) +
    (effectiveNativeTools.toolSearch ? 1 : 0) +
    (effectiveNativeTools.applyPatch ? 1 : 0);

  // 快捷图标：直接打开对应子菜单，再次点击同一图标则收起
  const handleOpenMenuView = (view: "thinking" | "fastMode"): void => {
    if (isModelMenuOpen) {
      if (modelMenuView === view) {
        handleToggleModelMenu();
      } else {
        setModelMenuView(view);
      }
      return;
    }
    setModelMenuView(view);
    handleToggleModelMenu();
  };

  return (
    <div className="model-selector" ref={dropdownRef}>
      <button
        className={`toolbar-btn model ${modelError ? "model-error" : ""}`}
        aria-label={labels.selectModel}
        aria-expanded={isModelMenuOpen}
        onClick={handleToggleModelMenu}
        disabled={effectiveApiConfigs.length === 0 || !runtimeApiConfig}
        title={
          effectiveApiConfigs.length === 0 || !runtimeApiConfig
            ? labels.noApiConfig
            : labels.selectModel
        }
        type="button"
      >
        {modelError ? (
          <AlertCircle size={14} className="model-icon" />
        ) : (
          <ModelBrandIcon model={displayModel} size={14} />
        )}
        <span className="model-name" title={displayModel}>
          {displayModel}
        </span>
        {/* 仅图标，点击直达子菜单；阻止冒泡避免触发外层按钮；title="" 屏蔽外层原生 title */}
        <Tooltip
          content={
            thinkingError ??
            (isLoadingApiConfig
              ? t("chat.loadingApiConfig")
              : t("chat.thinkingStrengthWithValue", {
                  values: { value: thinkingLabel },
                }))
          }
        >
          <span
            className="model-trigger-thinking"
            style={thinkingTintStyle}
            title=""
            role="button"
            aria-label={t("chat.thinkingStrength")}
            onClick={(event) => {
              event.stopPropagation();
              if (!isLoadingApiConfig) {
                handleOpenMenuView("thinking");
              }
            }}
          >
            {isLoadingApiConfig ? (
              <Loader2 size={12} className="spin" />
            ) : thinkingError ? (
              <AlertCircle size={12} />
            ) : (
              <ActiveThinkingIcon size={12} />
            )}
          </span>
        </Tooltip>
        {showFastMode && (
          <Tooltip
            content={
              fastModeError ??
              t("chat.fastModeActive", {
                values: { tier: activeFastModeLabel },
              })
            }
          >
            <span
              className={`model-trigger-fast${
                responsesFastMode === "off" ? " is-off" : ""
              }`}
              title=""
              role="button"
              aria-label={t("chat.fastMode")}
              aria-disabled={isStreaming || isLoadingApiConfig}
              onClick={(event) => {
                event.stopPropagation();
                if (!isStreaming && !isLoadingApiConfig) {
                  handleOpenMenuView("fastMode");
                }
              }}
            >
              {responsesFastMode === "off" ? (
                <Zap size={12} />
              ) : (
                <ActiveFastModeIcon size={12} />
              )}
            </span>
          </Tooltip>
        )}
        {supportsWebSearch && effectiveWebSearchEnabled && (
          <Tooltip
            content={`${t("chatInput.nativeTools.webSearch")}: ${
              requestMethod === "responses"
                ? t(
                    isCachedWebSearch
                      ? "chatInput.nativeTools.cached"
                      : "chatInput.nativeTools.live",
                  )
                : t("settings.enabled")
            } · ${t("chatInput.nativeTools.webSearchTooltip")}`}
          >
            <span
              className={`model-trigger-web-search ${
                isCachedWebSearch ? "is-cached" : "is-live"
              }`}
              title=""
              role="button"
              aria-label={t("chatInput.nativeTools.webSearchTooltip")}
              aria-pressed={true}
              onClick={(event) => {
                event.stopPropagation();
                if (!isLoadingApiConfig && !isStreaming) {
                  handleToggleNativeWebSearch?.();
                }
              }}
            >
              {isCachedWebSearch ? (
                <GlobeLock size={12} aria-hidden="true" />
              ) : (
                <span className="model-trigger-web-search-live-wrap">
                  <Globe size={12} aria-hidden="true" />
                  <span
                    className="model-trigger-web-search-live-dot"
                    aria-hidden="true"
                  />
                </span>
              )}
            </span>
          </Tooltip>
        )}
        <ChevronDown size={12} />
      </button>
      {(isModelMenuOpen || isMenuClosing) &&
        createPortal(
          <div
            ref={panelRef}
            className={`model-dropdown drop-${modelDropdownDir}${
              displayView === "apiProfile" ? " is-api-profile-view" : ""
            }${isMenuClosing ? " is-closing" : ""}`}
            style={{
              position: "fixed",
              left: dropdownPosition?.left ?? 0,
              top: dropdownPosition?.top ?? 0,
              right: "auto",
              bottom: "auto",
              zIndex: 110,
              visibility: dropdownPosition ? "visible" : "hidden",
            }}
            onKeyDown={handleDropdownKeyDown}
          >
            {displayView === "root" && (
              <div className="model-dropdown-list">
                <button
                  className="model-dropdown-item"
                  onClick={() => setModelMenuView("model")}
                  type="button"
                >
                  <span className="model-dropdown-item-name">
                    {t("chat.model")}
                  </span>
                  <span className="model-menu-value">
                    <ModelBrandIcon model={displayModel} size={14} />
                    <span
                      className="model-menu-value-text"
                      title={displayModel}
                    >
                      {displayModel}
                    </span>
                    <ChevronRight size={12} />
                  </span>
                </button>
                <button
                  className="model-dropdown-item"
                  disabled={!runtimeApiConfig || isLoadingApiConfig}
                  onClick={() => setModelMenuView("thinking")}
                  type="button"
                >
                  <span className="model-dropdown-item-name">
                    {t("chat.thinkingStrength")}
                  </span>
                  <span className="model-menu-value">
                    {isLoadingApiConfig ? (
                      <Loader2 size={14} className="spin" />
                    ) : thinkingError ? (
                      <AlertCircle size={14} />
                    ) : (
                      <ActiveThinkingIcon size={14} style={thinkingTintStyle} />
                    )}
                    <span
                      className={`model-menu-value-text${
                        thinkingLabelStyle ? " thinking-grad-text" : ""
                      }`}
                      style={thinkingLabelStyle}
                    >
                      {thinkingLabel}
                    </span>
                    <ChevronRight size={12} />
                  </span>
                </button>
                {showFastMode && (
                  <button
                    className="model-dropdown-item"
                    disabled={
                      !runtimeApiConfig || isLoadingApiConfig || isStreaming
                    }
                    onClick={() => setModelMenuView("fastMode")}
                    type="button"
                    title={fastModeError ?? fastModeHint}
                  >
                    <span className="model-dropdown-item-name with-icon">
                      <Zap size={14} className="thinking-option-icon" />
                      <span>{t("chat.fastMode")}</span>
                    </span>
                    <span className="model-menu-value">
                      <span className="model-menu-value-text">
                        {activeFastModeLabel}
                      </span>
                      <ChevronRight size={12} />
                    </span>
                  </button>
                )}
                {requestMethod === "responses" && (
                  <button
                    className="model-dropdown-item"
                    disabled={
                      !runtimeApiConfig || isLoadingApiConfig || isStreaming
                    }
                    onClick={() => setModelMenuView("nativeTools")}
                    type="button"
                  >
                    <span className="model-dropdown-item-name with-icon">
                      <SlidersHorizontal
                        size={14}
                        className="thinking-option-icon"
                      />
                      <span>{t("chatInput.nativeTools.title")}</span>
                      {hasNativeToolsOverride && (
                        <span className="native-tools-override-badge">
                          {t("chatInput.nativeTools.overrideActive")}
                        </span>
                      )}
                    </span>
                    <span className="model-menu-value">
                      <span className="model-menu-value-text">
                        {activeNativeToolsCount > 0
                          ? `${activeNativeToolsCount}`
                          : t("chatInput.nativeTools.off")}
                      </span>
                      <ChevronRight size={12} />
                    </span>
                  </button>
                )}
                {supportsWebSearch && requestMethod !== "responses" && (
                  <button
                    className={`model-dropdown-item ${
                      effectiveWebSearchEnabled ? "active" : ""
                    }`}
                    disabled={
                      !runtimeApiConfig || isLoadingApiConfig || isStreaming
                    }
                    onClick={() => handleToggleNativeWebSearch?.()}
                    type="button"
                  >
                    <span className="model-dropdown-item-name with-icon">
                      <Globe size={14} className="thinking-option-icon" />
                      <span>{t("chatInput.nativeTools.webSearch")}</span>
                    </span>
                    {effectiveWebSearchEnabled && (
                      <Check size={14} className="model-dropdown-check" />
                    )}
                  </button>
                )}
                {effectiveApiConfigs.length > 0 && (
                  <button
                    className="model-dropdown-item"
                    onClick={() => setModelMenuView("apiProfile")}
                    type="button"
                  >
                    <span className="model-dropdown-item-name">
                      {labels.selectApiProfile}
                    </span>
                    <span className="model-menu-value">
                      <span
                        className="model-menu-value-text"
                        title={runtimeApiConfig?.displayName}
                      >
                        {runtimeApiConfig?.displayName ||
                          labels.selectApiProfile}
                      </span>
                      <ChevronRight size={12} />
                    </span>
                  </button>
                )}
              </div>
            )}
            {displayView === "root" && (
              <OAuthQuotaPanel
                config={selectedApiConfig}
                refresh={quotaRefresh}
              />
            )}
            {displayView === "apiProfile" && (
              <>
                <div className="model-menu-header">
                  <button
                    aria-label={t("common.back")}
                    className="model-menu-back"
                    onClick={() => setModelMenuView("root")}
                    type="button"
                  >
                    <ChevronLeft size={14} />
                  </button>
                  <span>{labels.selectApiProfile}</span>
                </div>
                <div className="model-dropdown-search">
                  <Search size={13} className="model-dropdown-search-icon" />
                  <input
                    autoFocus
                    className="model-dropdown-search-input"
                    type="text"
                    value={apiProfileSearchQuery}
                    onChange={(event) =>
                      setApiProfileSearchQuery(event.target.value)
                    }
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        setApiProfileSearchQuery("");
                      }
                    }}
                    placeholder={labels.searchApiProfiles}
                  />
                  {apiProfileSearchQuery && (
                    <button
                      className="model-dropdown-search-clear"
                      type="button"
                      aria-label={labels.searchApiProfiles}
                      onClick={() => setApiProfileSearchQuery("")}
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
                <div className="model-dropdown-list" ref={apiProfileListRef}>
                  {effectiveApiConfigs.length > 0 &&
                    filteredApiConfigs.length === 0 && (
                      <div className="model-dropdown-empty">
                        {labels.noMatchingApiProfiles}
                      </div>
                    )}
                  {filteredApiConfigs.map((config, index) => (
                    <div
                      key={config.profileName}
                      {...apiConfigReorder.getDropTargetProps(
                        config.profileName,
                      )}
                      className={`model-dropdown-item ${
                        config.profileName === selectedApiProfile
                          ? "active"
                          : ""
                      } ${apiProfileActiveIndex === index ? "highlighted" : ""}${
                        apiConfigReorder.draggingName === config.profileName
                          ? " is-dragging"
                          : ""
                      }${
                        apiConfigReorder.dropTargetName === config.profileName
                          ? apiConfigReorder.dropPlacement === "before"
                            ? " is-drop-before"
                            : " is-drop-after"
                          : ""
                      }`}
                      onClick={() => {
                        void handleSelectApiProfile(config.profileName);
                      }}
                      onMouseEnter={() => setApiProfileActiveIndex(index)}
                      onKeyDown={(event) => {
                        // 焦点在行内的按钮（图钉/编辑）上时，把按键交给按钮自身处理。
                        if (event.target !== event.currentTarget) {
                          return;
                        }
                        if (event.key === " ") {
                          event.preventDefault();
                          void handleSelectApiProfile(config.profileName);
                        }
                      }}
                      role="button"
                      tabIndex={-1}
                    >
                      <span
                        className="model-dropdown-drag-handle"
                        {...apiConfigReorder.getDragHandleProps(
                          config.profileName,
                        )}
                        title={t("settings.apiDragToReorder", {
                          defaultValue: "Drag to reorder",
                        })}
                      >
                        <GripVertical size={12} />
                      </span>
                      <span
                        className="model-dropdown-item-name"
                        title={config.displayName}
                      >
                        {config.displayName}
                      </span>
                      <span
                        className="model-dropdown-item-model"
                        title={
                          config.advancedModel || config.basicModel || undefined
                        }
                      >
                        {(config.advancedModel || config.basicModel) && (
                          <ModelBrandIcon
                            model={
                              config.advancedModel || config.basicModel || ""
                            }
                            size={12}
                          />
                        )}
                        <span className="model-dropdown-item-model-text">
                          {config.advancedModel || config.basicModel || "-"}
                        </span>
                      </span>
                      {config.profileName === selectedApiProfile && (
                        <Check size={14} className="model-dropdown-check" />
                      )}
                      {config.isActive ? (
                        <span
                          className="model-dropdown-default-mark"
                          title={t("settings.activeProfile", {
                            defaultValue: "Enabled profile",
                          })}
                        >
                          <Pin size={11} fill="currentColor" />
                        </span>
                      ) : (
                        <Tooltip
                          content={t("settings.clickToActivate", {
                            defaultValue: "Set as default profile",
                          })}
                        >
                          <button
                            className="model-dropdown-pin-btn"
                            aria-label={t("settings.clickToActivate", {
                              defaultValue: "Set as default profile",
                            })}
                            onClick={(event) => {
                              event.stopPropagation();
                              void handleSetDefaultApiProfile(config);
                            }}
                            disabled={pendingDefaultProfile !== null}
                            type="button"
                          >
                            {pendingDefaultProfile === config.profileName ? (
                              <Loader2 size={12} className="spin" />
                            ) : (
                              <Pin size={12} />
                            )}
                          </button>
                        </Tooltip>
                      )}
                      <Tooltip
                        content={t("settings.apiEditTitle", {
                          defaultValue: "Edit profile",
                        })}
                      >
                        <button
                          className="model-dropdown-edit-btn"
                          aria-label={t("settings.apiEditTitle", {
                            defaultValue: "Edit profile",
                          })}
                          onClick={(event) => {
                            event.stopPropagation();
                            setEditingApiConfig(config);
                          }}
                          type="button"
                        >
                          <Pencil size={12} />
                        </button>
                      </Tooltip>
                    </div>
                  ))}
                </div>
                <div className="model-dropdown-footer">
                  <button
                    className="model-dropdown-action"
                    disabled={!onNavigateToView}
                    onClick={() => {
                      onNavigateToView?.("api-settings");
                      handleToggleModelMenu();
                    }}
                    type="button"
                  >
                    <Settings size={14} />
                    <span>{t("settings.apiSettings")}</span>
                  </button>
                </div>
              </>
            )}
            {displayView === "model" &&
              (isManualMode ? (
                <>
                  <div className="model-menu-header">
                    <button
                      aria-label={t("common.back")}
                      className="model-menu-back"
                      onClick={() => setModelMenuView("root")}
                      type="button"
                    >
                      <ChevronLeft size={14} />
                    </button>
                    <span>{labels.manualModel}</span>
                  </div>
                  <div className="model-manual-input">
                    <input
                      autoFocus
                      value={manualValue}
                      onChange={(event) => setManualValue(event.target.value)}
                      onKeyDown={handleManualKeyDown}
                      placeholder={labels.manualModelPlaceholder}
                      className="model-manual-field"
                    />
                    <div className="model-manual-actions">
                      <button
                        className="model-manual-btn secondary"
                        onClick={() => setIsManualMode(false)}
                        type="button"
                      >
                        {labels.cancel}
                      </button>
                      <button
                        className="model-manual-btn primary"
                        onClick={() => void handleConfirmManualModel()}
                        disabled={!manualValue.trim()}
                        type="button"
                      >
                        {labels.confirm}
                      </button>
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div className="model-menu-header">
                    <button
                      aria-label={t("common.back")}
                      className="model-menu-back"
                      onClick={() => setModelMenuView("root")}
                      type="button"
                    >
                      <ChevronLeft size={14} />
                    </button>
                    <span>{labels.selectModel}</span>
                  </div>
                  {modelError && (
                    <div className="model-dropdown-error">
                      <AlertCircle size={14} />
                      <span>{modelError}</span>
                      <button
                        className="model-dropdown-retry"
                        onClick={() => void handleRetryFetchModels()}
                        disabled={isLoadingModels}
                        type="button"
                      >
                        {labels.retry}
                      </button>
                    </div>
                  )}
                  <div className="model-dropdown-search">
                    <Search size={13} className="model-dropdown-search-icon" />
                    <input
                      autoFocus
                      className="model-dropdown-search-input"
                      type="text"
                      value={modelSearchQuery}
                      onChange={(event) =>
                        setModelSearchQuery(event.target.value)
                      }
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          setModelSearchQuery("");
                        }
                      }}
                      placeholder={labels.searchModels}
                    />
                    {modelSearchQuery && (
                      <button
                        className="model-dropdown-search-clear"
                        type="button"
                        aria-label={labels.searchModels}
                        onClick={() => setModelSearchQuery("")}
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                  <div className="model-dropdown-list" ref={modelListRef}>
                    {isLoadingModels ? (
                      <div className="model-dropdown-status" aria-live="polite">
                        <Loader2 size={14} className="spin" />
                        <span>{labels.loadingModels}</span>
                      </div>
                    ) : (
                      <>
                        {models.length === 0 && !modelError && (
                          <div className="model-dropdown-empty">
                            {labels.noModelsFound}
                          </div>
                        )}
                        {models.length > 0 && filteredModels.length === 0 && (
                          <div className="model-dropdown-empty">
                            {labels.noMatchingModels}
                          </div>
                        )}
                        {filteredModels.map((model, index) => (
                          <button
                            key={model.id}
                            className={`model-dropdown-item ${
                              selectedModel === model.id ? "active" : ""
                            } ${modelActiveIndex === index ? "highlighted" : ""}`}
                            onClick={() => void handleSelectModel(model.id)}
                            onMouseEnter={() => setModelActiveIndex(index)}
                            type="button"
                            title={model.id}
                          >
                            <span className="model-dropdown-item-name with-icon">
                              <ModelBrandIcon model={model.id} size={16} />
                              <span className="model-dropdown-item-name-text">
                                {model.id}
                              </span>
                              {model.contextLength != null &&
                                model.contextLength > 0 && (
                                  <span
                                    className="model-dropdown-context-badge"
                                    title={t("chat.modelContextWindow", {
                                      values: {
                                        value:
                                          model.contextLength.toLocaleString(),
                                      },
                                    })}
                                  >
                                    {formatContextWindow(model.contextLength)}
                                  </span>
                                )}
                            </span>
                            {selectedModel === model.id && (
                              <Check
                                size={14}
                                className="model-dropdown-check"
                              />
                            )}
                          </button>
                        ))}
                      </>
                    )}
                  </div>
                  <div className="model-dropdown-footer model-dropdown-footer-actions">
                    <button
                      className="model-dropdown-action"
                      onClick={() => void handleRetryFetchModels()}
                      disabled={isLoadingModels}
                      title={labels.refreshModels}
                      type="button"
                    >
                      <RefreshCw size={14} />
                      <span>{labels.refreshModels}</span>
                    </button>
                    <button
                      className="model-dropdown-action"
                      onClick={handleOpenManualMode}
                      type="button"
                    >
                      <Keyboard size={14} />
                      <span>{labels.manualModel}</span>
                    </button>
                  </div>
                </>
              ))}
            {displayView === "thinking" && (
              <ThinkingStrengthMenu
                open={isModelMenuOpen}
                value={thinkingValue}
                options={thinkingOptions}
                subtitle={requestMethod}
                showBack
                onBack={() => setModelMenuView("root")}
                onSelect={(value) => void handleSelectThinking(value)}
              />
            )}
            {displayView === "fastMode" && (
              <>
                <div className="model-menu-header">
                  <button
                    aria-label={t("common.back")}
                    className="model-menu-back"
                    onClick={() => setModelMenuView("root")}
                    type="button"
                  >
                    <ChevronLeft size={14} />
                  </button>
                  <span>{t("chat.fastMode")}</span>
                </div>
                <div className="model-dropdown-list">
                  {fastModeOptions.map((option) => {
                    const FastModeOptionIcon = option.icon;

                    return (
                      <button
                        key={option.value}
                        className={`model-dropdown-item ${
                          responsesFastMode === option.value ? "active" : ""
                        }`}
                        onClick={() =>
                          void handleSelectResponsesFastMode(option.value)
                        }
                        type="button"
                      >
                        <span className="model-dropdown-item-name with-icon">
                          <FastModeOptionIcon
                            size={14}
                            className="thinking-option-icon"
                          />
                          <span>{option.label}</span>
                        </span>
                        {responsesFastMode === option.value && (
                          <Check size={14} className="model-dropdown-check" />
                        )}
                      </button>
                    );
                  })}
                </div>
              </>
            )}
            {displayView === "nativeTools" && (
              <>
                <div className="model-menu-header">
                  <button
                    aria-label={t("common.back")}
                    className="model-menu-back"
                    onClick={() => setModelMenuView("root")}
                    type="button"
                  >
                    <ChevronLeft size={14} />
                  </button>
                  <span>{t("chatInput.nativeTools.title")}</span>
                  <small>
                    {hasNativeToolsOverride
                      ? t("chatInput.nativeTools.overrideActive")
                      : t("chatInput.nativeTools.followDefault")}
                  </small>
                </div>
                <div className="model-dropdown-list native-tools-menu">
                  <div className="native-tools-row">
                    <div className="native-tools-row-main">
                      <span className="model-dropdown-item-name with-icon">
                        <Globe size={14} className="thinking-option-icon" />
                        <span>{t("chatInput.nativeTools.webSearch")}</span>
                      </span>
                      <div
                        className="native-tools-segmented"
                        role="group"
                        aria-label={t("chatInput.nativeTools.webSearch")}
                      >
                        {(["off", "cached", "live"] as WebSearchMode[]).map(
                          (mode) => (
                            <button
                              key={mode}
                              type="button"
                              className={`native-tools-segment-btn is-${mode}${
                                effectiveNativeTools.webSearch === mode
                                  ? " is-active"
                                  : ""
                              }`}
                              onClick={() =>
                                handleUpdateResponsesNativeToolsOverride?.(
                                  (prev) => ({
                                    ...(prev ?? {}),
                                    webSearch: mode,
                                  }),
                                )
                              }
                            >
                              {mode === "cached" ? (
                                <GlobeLock size={11} aria-hidden="true" />
                              ) : mode === "live" ? (
                                <Globe size={11} aria-hidden="true" />
                              ) : null}
                              <span>
                                {t(
                                  mode === "off"
                                    ? "chatInput.nativeTools.off"
                                    : mode === "cached"
                                      ? "chatInput.nativeTools.cached"
                                      : "chatInput.nativeTools.live",
                                )}
                              </span>
                            </button>
                          ),
                        )}
                      </div>
                    </div>
                  </div>
                  <button
                    className={`model-dropdown-item ${
                      effectiveNativeTools.imageGeneration ? "active" : ""
                    }`}
                    onClick={() =>
                      handleUpdateResponsesNativeToolsOverride?.((prev) => ({
                        ...(prev ?? {}),
                        imageGeneration: !effectiveNativeTools.imageGeneration,
                      }))
                    }
                    type="button"
                  >
                    <span className="model-dropdown-item-name with-icon">
                      <ImageIcon size={14} className="thinking-option-icon" />
                      <span>{t("chatInput.nativeTools.imageGeneration")}</span>
                    </span>
                    {effectiveNativeTools.imageGeneration && (
                      <Check size={14} className="model-dropdown-check" />
                    )}
                  </button>
                  <button
                    className={`model-dropdown-item ${
                      effectiveNativeTools.videoRead ? "active" : ""
                    }`}
                    onClick={() =>
                      handleUpdateResponsesNativeToolsOverride?.((prev) => ({
                        ...(prev ?? {}),
                        videoRead: !effectiveNativeTools.videoRead,
                      }))
                    }
                    type="button"
                  >
                    <span className="model-dropdown-item-name with-icon">
                      <Video size={14} className="thinking-option-icon" />
                      <span>{t("chatInput.nativeTools.videoRead")}</span>
                    </span>
                    {effectiveNativeTools.videoRead && (
                      <Check size={14} className="model-dropdown-check" />
                    )}
                  </button>
                  <button
                    className={`model-dropdown-item ${
                      effectiveNativeTools.toolSearch ? "active" : ""
                    }`}
                    onClick={() =>
                      handleUpdateResponsesNativeToolsOverride?.((prev) => ({
                        ...(prev ?? {}),
                        toolSearch: !effectiveNativeTools.toolSearch,
                      }))
                    }
                    type="button"
                  >
                    <span className="model-dropdown-item-name with-icon">
                      <Search size={14} className="thinking-option-icon" />
                      <span>{t("chatInput.nativeTools.toolSearch")}</span>
                    </span>
                    {effectiveNativeTools.toolSearch && (
                      <Check size={14} className="model-dropdown-check" />
                    )}
                  </button>
                  <button
                    className={`model-dropdown-item ${
                      effectiveNativeTools.applyPatch ? "active" : ""
                    }`}
                    onClick={() =>
                      handleUpdateResponsesNativeToolsOverride?.((prev) => ({
                        ...(prev ?? {}),
                        applyPatch: !effectiveNativeTools.applyPatch,
                      }))
                    }
                    type="button"
                  >
                    <span className="model-dropdown-item-name with-icon">
                      <FileDiff size={14} className="thinking-option-icon" />
                      <span>{t("chatInput.nativeTools.applyPatch")}</span>
                    </span>
                    {effectiveNativeTools.applyPatch && (
                      <Check size={14} className="model-dropdown-check" />
                    )}
                  </button>
                </div>
                {hasNativeToolsOverride && (
                  <div className="model-dropdown-footer">
                    <button
                      className="model-dropdown-action"
                      onClick={() =>
                        handleResetResponsesNativeToolsOverride?.()
                      }
                      type="button"
                    >
                      <RotateCcw size={14} />
                      <span>{t("chatInput.nativeTools.resetToDefault")}</span>
                    </button>
                  </div>
                )}
              </>
            )}
          </div>,
          document.body,
        )}
      <ApiSettingsEditModal
        config={editingApiConfig}
        onClose={() => setEditingApiConfig(null)}
        onSaved={(list, savedProfileName) => {
          const previousProfileName = editingApiConfig?.profileName ?? null;
          setApiConfigsOverride(list);
          setEditingApiConfig(null);
          handleApiConfigSaved(list, previousProfileName, savedProfileName);
        }}
      />
    </div>
  );
};
