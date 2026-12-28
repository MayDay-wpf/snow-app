import { refreshDrawingModelCapabilities } from "../../utils/imageEditCapability";
import {
  BadgeCheck,
  ChevronDown,
  ChevronUp,
  CircleCheck,
  Clock,
  Copy,
  Download,
  Eye,
  EyeOff,
  Gauge,
  GripVertical,
  ImageIcon,
  Layers,
  Loader2,
  Minus,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  SearchX,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from "react";
import { AutoDismissNotice } from "../AutoDismissNotice";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { Modal } from "../common/Modal";
import { CustomSelect, type CustomSelectOption } from "../common/CustomSelect";
import { useI18n } from "../../i18n";
import { allowsEmptyKey } from "../../../shared/auxiliaryRequest";
import { AuxiliaryRequestFields } from "./apiSettings/AuxiliaryRequestFields";
import { ModelBrandIcon } from "../common/ModelBrandIcon";
import { ApiModelCombobox } from "./apiSettings/ApiModelCombobox";
import {
  ApiSettingsFieldLabel,
  ApiSettingsHintIcon,
} from "./apiSettings/ApiSettingsFieldLabel";
import { ApiSettingsFormActions } from "./apiSettings/ApiSettingsFormPanel";
import { ProxySettingSelect } from "./proxyBrowserSettings/ProxySettingSelect";
import { ApiSettingsSelectionBar } from "./apiSettings/ApiSettingsSelectionBar";
import { ConfigTransferChoiceModal } from "./apiSettings/ConfigTransferChoiceModal";
import { ImportConflictModal } from "./apiSettings/ImportConflictModal";
import { useModelConfigTransfer } from "./apiSettings/useModelConfigTransfer";
import { buildDuplicateName } from "./duplicateName";
import { insertApp, removeApp } from "./imagegenSettings/appDraft";
import { ComfyAppList, ComfyAppsEntry } from "./imagegenSettings/ComfyAppList";
import {
  WorkflowProfileEditor,
  ProfileModal,
} from "./imagegenSettings/WorkflowProfileEditor";
import { profileText } from "./imagegenSettings/profileMessages";
import { profileExecutionKey } from "./imagegenSettings/profileRevision";
import {
  cloneAppSettings,
  samplingConflict,
  samplingFields,
  grantsSampling,
} from "./imagegenSettings/profileSampling";
import {
  profileKey,
  readParamMap,
  type ParamMap,
  validProfileShape,
  type ProfileGraph,
} from "./imagegenSettings/workflowProfile";
import {
  applyCapability,
  applyComfyBindingToChannel,
  comfyEndpointKey,
  comfyModelIdFromWorkflow,
  filterImageModels,
  forceApplyCapability,
  getModelCapabilities,
  normalizeModelList,
  openaiStandardCaps,
  resolvePrimaryIndex,
  shouldApplyComfyDirectory,
  shouldClearComfyStateAfterProbe,
  shouldContinueComfyRecheck,
  supportsArbitraryOpenAISize,
  type ComfyServiceProbeStatus,
  type KnownImageModel,
} from "./imagegenSettings/panelLogic";
import {
  GeminiSizeControls,
  GptImage2SizeControls,
  sizePresetOptions,
} from "./imagegenSettings/SizeControls";
import type { Model } from "../../../preload";
import {
  API_CONFIG_ROW_ATTRIBUTE,
  useApiConfigReorder,
} from "./apiSettings/apiConfigReorder";
import {
  COMFY_PLACEHOLDER_MODEL_ID,
  DEFAULT_GEMINI_BASE_URL,
  DEFAULT_IMAGE_GEN_CHANNEL,
  DEFAULT_IMAGE_GEN_MAX_CONCURRENT,
  DEFAULT_IMAGE_GEN_TIMEOUT_SECS,
  DEFAULT_IMAGE_GEN_EXECUTION_MODE,
  DEFAULT_NOVELAI_BASE_URL,
  DEFAULT_OPENAI_BASE_URL,
  GEMINI_MODEL_EXAMPLES,
  GEMINI_ASPECT_RATIOS,
  IMAGE_GEN_MAX_CONCURRENT_RANGE,
  IMAGE_GEN_SETTING_CODE,
  IMAGE_GEN_SETTING_NAME,
  IMAGE_GEN_TIMEOUT_RANGE,
  IMAGE_GEN_TEMPLATES,
  NOVELAI_MODEL_EXAMPLES,
  OPENAI_MODEL_EXAMPLES,
  OPENAI_SIZE_PRESETS,
  OPENAI_SIZE_TIERS,
  buildGeminiSize,
  getGeminiSizePresets,
  matchGeminiSizePreset,
  matchOpenAISizePreset,
} from "./imagegenSettings/constants";
import {
  formatJsonObject,
  generateChannelId,
  parseAgentControlsJson,
  parseTaskContractJson,
  readImageGenSettingsJson,
  toImageGenSettingsJson,
  withContractReadiness,
} from "./imagegenSettings/utils";
import {
  isGeminiFamilyModel,
  resolveModelCapability,
} from "./imagegenSettings/modelCapabilities";
import type {
  ImageGenChannelValue,
  ImageGenExecutionMode,
  ImageGenModelItem,
  ImageGenProvider,
  ImageGenTemplate,
} from "./imagegenSettings/types";

/** ComfyUI 模型项的高级 JSON 编辑字段。 */
type AdvancedJsonField = "agentControls" | "taskContract";

/** 按模型项缓存的 textarea 原始文本（键 = 模型项 id）。 */
type AdvancedJsonTextDraft = {
  agentControls?: string;
  taskContract?: string;
};

/** 按模型项缓存的字段错误（仅保存前校验时写入）。 */
type AdvancedJsonFieldErrors = {
  agentControls?: string;
  taskContract?: string;
};

/**
 * ComfyUI 工作流绑定的写入目标。
 *
 * - channel：渠道级默认工作流（`draft.workflow`），供没有自己工作流的模型项回退；
 * - model：某个模型项自己的工作流。**只认内部 ID，不带下标** —— 解析是异步的，
 *   期间删除页签会让后面的项前移，按旧下标写入就会落到别人身上。
 */
type ComfyBindTarget =
  { kind: "channel" } | { kind: "model"; itemId: string; nextModelId?: string };

/** 工作流来源：画布（ComfyUI 当前内容）/ 本地副本 / 自由输入（旧顺序）。 */
type ComfyWorkflowSourceKind = "canvas" | "library" | "auto";

/** 解析结果：只描述「这个工作流能怎么调」，不碰草稿。 */
type ResolvedComfyWorkflow = {
  /** 真正要绑的标识：画布会换成工作流库里的副本名。 */
  identifier: string;
  /** `library` = 已转换的库内工作流；`canvas` = 刚从画布转换而来。 */
  source: "library" | "canvas";
  contractJson?: string;
  /** 展示给用户的结论（节点数 / 转换告警）。 */
  message: string;
  readiness?: unknown;
};

/** textarea 文本缓存的键：模型项 id 唯一；缺失时退回下标。 */
const advancedJsonKey = (item: ImageGenModelItem, index: number): string =>
  (item.id ?? "").trim() || `model-${index}`;

/**
 * 空串视为「未设置」。
 *
 * 模型项留空表示**继承渠道默认值**；`??` 只挡 null/undefined，会把空串当成
 * 「有值」，保存时就把渠道默认尺寸/质量覆盖成空串。
 */
const nonEmpty = (value: string | undefined | null): string | undefined => {
  const trimmed = (value ?? "").trim();
  return trimmed === "" ? undefined : trimmed;
};

/** 设置页预检结果：服务连接与图片可用性分开报告。 */
type ComfyReadinessIssue = {
  code: string;
  severity: "error" | "warning";
  message: string;
  items?: string[];
};

type ComfyReadiness = {
  /** ready = 服务已验证且无阻断；offline = 只完成离线分析；blocked = 有阻断项。 */
  status: "ready" | "offline" | "blocked";
  ready: boolean;
  serviceConnected: boolean;
  issues: ComfyReadinessIssue[];
  referenceSlots: number;
  hasPrompt: boolean;
  hasSeed: boolean;
  /** seed 是否真的可写（有落点且策略未锁定）；旧后端缺失时回退 hasSeed。 */
  seedWritable: boolean;
  /** 可提交的参考图数量（角色未确认时收敛为 1，不是候选槽位数）。 */
  maxReferenceImages: number;
  /** 多参考图落点是否已确认（Autogrow 或 paramMap 覆盖全部槽位）。 */
  referenceRolesConfirmed: boolean;
};

/** 独立的服务探测状态：只回答 ComfyUI 是否在线，不代表工作流可用。 */
type ComfyServiceState = {
  status: "idle" | "checking" | "connected" | "unreachable";
  message?: string;
  version?: string;
};

/** 严格解析后端 readiness；字段缺失时不伪造“已就绪”。 */
const parseComfyReadiness = (raw: unknown): ComfyReadiness | null => {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const value = raw as Record<string, unknown>;
  const issues: ComfyReadinessIssue[] = [];
  if (Array.isArray(value.issues)) {
    for (const item of value.issues) {
      if (typeof item !== "object" || item === null) {
        continue;
      }
      const entry = item as Record<string, unknown>;
      if (typeof entry.code !== "string" || typeof entry.message !== "string") {
        continue;
      }
      issues.push({
        code: entry.code,
        severity: entry.severity === "error" ? "error" : "warning",
        message: entry.message,
        items: Array.isArray(entry.items)
          ? entry.items.filter(
              (entryItem): entryItem is string => typeof entryItem === "string",
            )
          : undefined,
      });
    }
  }
  const serviceConnected = value.serviceConnected === true;
  // 旧后端没有 status：按「ready 且服务已验证」才算 ready，绝不因离线亮绿灯。
  const status =
    value.status === "ready" ||
    value.status === "offline" ||
    value.status === "blocked"
      ? value.status
      : value.ready === true
        ? serviceConnected
          ? "ready"
          : "offline"
        : "blocked";
  const hasSeed = value.hasSeed === true;
  const referenceSlots =
    typeof value.referenceSlots === "number" ? value.referenceSlots : 0;
  return {
    status,
    ready: status === "ready",
    serviceConnected,
    issues,
    referenceSlots,
    hasPrompt: value.hasPrompt === true,
    hasSeed,
    // 旧后端没有这两个字段：回退到「有落点即视为可写 / 槽位数＝可提交数」，
    // 保持旧行为而不是误报不可用。
    seedWritable:
      typeof value.seedWritable === "boolean" ? value.seedWritable : hasSeed,
    maxReferenceImages:
      typeof value.maxReferenceImages === "number"
        ? value.maxReferenceImages
        : referenceSlots,
    referenceRolesConfirmed:
      typeof value.referenceRolesConfirmed === "boolean"
        ? value.referenceRolesConfirmed
        : referenceSlots <= 1,
  };
};

/**
 * 已知生图模型知识表（别名 / 预览 / 弃用），用于模型下拉选项增强。
 * 模型 ID 依据 OpenAI SDK ImageModel 枚举与 Gemini 官方模型清单。
 */
const KNOWN_IMAGE_MODELS: KnownImageModel[] = [
  // OpenAI 兼容
  {
    id: "gpt-image-2.6-flare",
    provider: "openai",
    alias: "GPT Image 2.6 Flare",
  },
  {
    id: "gpt-image-2.6-sunburst",
    provider: "openai",
    alias: "GPT Image 2.6 Sunburst",
  },
  {
    id: "gpt-image-2.5-flare",
    provider: "openai",
    alias: "GPT Image 2.5 Flare",
  },
  {
    id: "gpt-image-2.5-sunburst",
    provider: "openai",
    alias: "GPT Image 2.5 Sunburst",
  },
  { id: "gpt-image-2", provider: "openai", alias: "GPT Image 2" },
  {
    id: "chatgpt-image-latest",
    provider: "openai",
    alias: "ChatGPT Image (latest)",
    preview: true,
  },
  { id: "dall-e-3", provider: "openai", alias: "DALL·E 3" },
  { id: "dall-e-2", provider: "openai", alias: "DALL·E 2", deprecated: true },
  {
    id: "grok-imagine-image-2.0",
    provider: "openai",
    alias: "Grok Imagine 2.0 (xAI)",
  },
  {
    id: "qwen-image-2.1",
    provider: "openai",
    alias: "Qwen Image 2.1 (通义千问)",
  },
  {
    id: "wanx2.1-t2i-plus",
    provider: "openai",
    alias: "Wanx 2.1 Plus (通义万相)",
  },
  {
    id: "niji-6",
    provider: "openai",
    alias: "Midjourney Niji 6 (二次元动漫)",
  },
  {
    id: "nai-diffusion-4-full",
    provider: "openai",
    alias: "NovelAI Diffusion Anime V4",
  },
  {
    id: "animagine-xl-3.1",
    provider: "openai",
    alias: "Animagine XL 3.1 (SDXL 动漫)",
  },
  {
    id: "flux-1.1-pro",
    provider: "openai",
    alias: "FLUX.1.1 Pro (超写实摄影)",
  },
  {
    id: "flux-1.1-ultra",
    provider: "openai",
    alias: "FLUX 1.1 Ultra (4MP Raw)",
  },
  {
    id: "cogview-3-plus",
    provider: "openai",
    alias: "CogView-3-Plus (智谱清言)",
  },
  {
    id: "cogview-4",
    provider: "openai",
    alias: "CogView-4 (智谱最新)",
  },
  {
    id: "qwen-image-2.1-turbo",
    provider: "openai",
    alias: "Qwen Image 2.1 Turbo (极速)",
  },
  {
    id: "wanx2.1-t2i-turbo",
    provider: "openai",
    alias: "Wanx 2.1 Turbo",
  },
  // Google Gemini
  {
    id: "gemini-nano-banana-2.1",
    provider: "gemini",
    alias: "Nano Banana 2.1 (最新香蕉 2.1)",
  },
  {
    id: "gemini-3.1-flash-image",
    provider: "gemini",
    alias: "Nano Banana 2 (3.1 Flash)",
  },
  {
    id: "gemini-3.1-flash-image-preview",
    provider: "gemini",
    alias: "Nano Banana 2 (Preview)",
    preview: true,
  },
  {
    id: "gemini-3-pro-image",
    provider: "gemini",
    alias: "Nano Banana Pro",
  },
  {
    id: "gemini-3-pro-image-preview",
    provider: "gemini",
    alias: "Nano Banana Pro (Preview)",
    preview: true,
  },
  {
    id: "gemini-3.1-flash-lite-image",
    provider: "gemini",
    alias: "Nano Banana 2 Lite",
  },
  {
    id: "gemini-2.5-flash-image",
    provider: "gemini",
    alias: "Nano Banana 1 (legacy)",
    deprecated: true,
  },
  {
    id: "imagen-3.0-generate-002",
    provider: "gemini",
    alias: "Imagen 3",
    deprecated: true,
  },
];

export function ImageGenSettingsPanel(): React.JSX.Element {
  const { t, locale } = useI18n();
  const profileMessage = profileText(locale);
  // 只记录本次编辑中明确应用过的版本。高级 JSON 不能为自身背书。
  const [reviewedProfiles, setReviewedProfiles] = useState(
    new Map<
      string,
      { item: ImageGenModelItem; key: string; execution: string }
    >(),
  );
  const [observedHashes, setObservedHashes] = useState(
    new Map<string, string>(),
  );
  const [newApp, setNewApp] = useState<{
    item: ImageGenModelItem;
    map: ParamMap;
  } | null>(null);
  const [launch, setLaunch] = useState<{
    id: string;
    action: "edit" | "copy";
    token: string;
  } | null>(null);
  const editorGeneration = useRef(0);
  // 切换端点、替换模板、关闭弹窗都使旧请求失效；旧 finally 也不能解锁新会话。
  const invalidateComfy = () => {
    editorGeneration.current++;
    comfyBindingRef.current = false;
    comfyServiceSeqRef.current++;
    comfyWorkflowsSeqRef.current++;
    comfyReadinessSeqRef.current++;
    setComfyBinding(false);
    setComfyBusy(false);
    setComfyMessage("");
    setNewApp(null);
    setLaunch(null);
    setModelPendingDeletion(null);
  };
  const resetProfileSession = () => {
    invalidateComfy();
    setReviewedProfiles(new Map());
    setObservedHashes(new Map());
  };
  const [channels, setChannels] = useState<ImageGenChannelValue[]>([]);
  /** 同一批次生图请求的最大并发数（1-8，立即保存）。 */
  const [maxConcurrent, setMaxConcurrent] = useState(
    DEFAULT_IMAGE_GEN_MAX_CONCURRENT,
  );
  /** persistChannels 闭包内读取最新并发数（避免 state 过期）。 */
  const maxConcurrentRef = useRef(DEFAULT_IMAGE_GEN_MAX_CONCURRENT);
  /** 生图请求超时（秒，60-3600，立即保存）。 */
  const [timeoutSecs, setTimeoutSecs] = useState(
    DEFAULT_IMAGE_GEN_TIMEOUT_SECS,
  );
  /** persistChannels 闭包内读取最新超时（避免 state 过期）。 */
  const timeoutSecsRef = useRef(DEFAULT_IMAGE_GEN_TIMEOUT_SECS);
  /** 生图执行模式（auto / sync / async，立即保存）。 */
  const [executionMode, setExecutionMode] = useState<ImageGenExecutionMode>(
    DEFAULT_IMAGE_GEN_EXECUTION_MODE,
  );
  /** persistChannels 闭包内读取最新执行模式（避免 state 过期）。 */
  const executionModeRef = useRef<ImageGenExecutionMode>(
    DEFAULT_IMAGE_GEN_EXECUTION_MODE,
  );
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const isMountedRef = useRef(true);

  // 弹窗编辑状态
  const [editorOpen, setEditorOpen] = useState(false);
  const [isNewChannel, setIsNewChannel] = useState(false);
  const [draft, setDraft] = useState<ImageGenChannelValue | null>(null);
  const [requestValid, setRequestValid] = useState(true);
  const customEndpoint = draft?.requestOptions?.baseUrlMode === "custom";
  const invalidRequest =
    draft?.provider !== "comfyui" &&
    (!requestValid || (customEndpoint && !draft?.baseUrl.trim()));
  const canFetchModels =
    draft?.provider !== "comfyui" && requestValid && !customEndpoint;
  // 异步绑定只读 React 已提交的草稿，不读发起请求时的闭包或未提交的渲染。
  const committedDraftRef = useRef<ImageGenChannelValue | null>(null);
  useLayoutEffect(() => {
    committedDraftRef.current = draft;
    return () => {
      committedDraftRef.current = null;
    };
  }, [draft]);
  const [draftSaving, setDraftSaving] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [activeModelIndex, setActiveModelIndex] = useState(0);
  // ComfyUI 模型项的高级 JSON 文本与错误：按模型项 key 缓存，
  // 切换模型 tab 不会丢掉正在编辑（甚至暂时非法）的原始文本。
  const [advancedJsonDrafts, setAdvancedJsonDrafts] = useState<
    Record<string, AdvancedJsonTextDraft>
  >({});
  const [advancedJsonErrors, setAdvancedJsonErrors] = useState<
    Record<string, AdvancedJsonFieldErrors>
  >({});
  // 本地 ComfyUI：从 /userdata 拉取的画布工作流与转换状态
  const [comfyWorkflows, setComfyWorkflows] = useState<string[]>([]);
  const [comfyLibrary, setComfyLibrary] = useState<
    { name: string; path: string }[]
  >([]);
  // 列表刷新中：只表示「正在向 ComfyUI 要工作流清单」。
  const [comfyBusy, setComfyBusy] = useState(false);
  // 绑定 / 转换工作流中：与列表刷新分开 —— 选中一个工作流不该让「刷新列表」转圈。
  const [comfyBinding, setComfyBinding] = useState(false);
  // 同步门禁：`comfyBinding` 是异步 state，快速连点两次会同时通过检查并并发
  // describe，最终可能把 B 的 model 配上 A 的 workflow。
  const comfyBindingRef = useRef(false);
  const [comfyMessage, setComfyMessage] = useState("");
  // 已成功拉过清单的端点：同一个 ComfyUI 只拉一次，换 baseUrl 才重拉。
  const [comfyLoadedAt, setComfyLoadedAt] = useState<string | null>(null);
  // 工作流预检：只展示，不阻断编辑；按工作流标识缓存，避免显示上一张图的结论。
  const [comfyReadiness, setComfyReadiness] = useState<ComfyReadiness | null>(
    null,
  );
  const [comfyReadinessFor, setComfyReadinessFor] = useState("");
  // 过期响应保护：打开/切换工作流时旧请求可能晚到，不能覆盖当前卡片。
  const comfyReadinessSeqRef = useRef(0);
  // 服务探测与工作流预检分开：ComfyUI 没启动时必须能直接回答「连不上」。
  const [comfyService, setComfyService] = useState<ComfyServiceState>({
    status: "idle",
  });
  const comfyServiceSeqRef = useRef(0);
  // 上一次探测的端点：地址一变就要把旧画布目录与旧预检一起作废。
  const comfyEndpointRef = useRef("");
  // 目录刷新序号：慢返回的旧地址结果不能覆盖新地址的列表。
  const comfyWorkflowsSeqRef = useRef(0);
  // ComfyUI：普通页面只显示当前工作流；选择器与多工作流管理按需展开。
  const [comfyWorkflowPickerOpen, setComfyWorkflowPickerOpen] = useState(false);
  const [comfyManageOpen, setComfyManageOpen] = useState(false);

  // 弹窗内模型列表（基于草稿的 baseUrl/apiKey）
  const [draftModels, setDraftModels] = useState<Model[]>([]);
  const [draftModelsLoading, setDraftModelsLoading] = useState(false);
  const [draftModelsError, setDraftModelsError] = useState<string | null>(null);

  // 搜索
  const [searchQuery, setSearchQuery] = useState("");

  // 表格多选与批量删除（与 LLM 模型表格一致）
  const [selectedChannelIds, setSelectedChannelIds] = useState<string[]>([]);
  const [bulkDeletePending, setBulkDeletePending] = useState(false);

  // 删除渠道确认对话框
  const [channelPendingDeletion, setChannelPendingDeletion] =
    useState<ImageGenChannelValue | null>(null);

  // 删除渠道内模型确认对话框（弹窗内二级确认，替代原生 window.confirm）
  const [modelPendingDeletion, setModelPendingDeletion] =
    useState<ImageGenModelItem | null>(null);

  // 顶部模板替换已有模型列表的确认（避免静默清空多模型配置）
  const [templatePendingApply, setTemplatePendingApply] = useState<
    string | null
  >(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    setIsLoading(true);
    setError("");

    try {
      const raw = await window.snow.getSystemSettingValue(
        IMAGE_GEN_SETTING_CODE,
      );
      const settings = readImageGenSettingsJson(raw);
      setChannels(settings.channels);
      setMaxConcurrent(settings.maxConcurrentImages);
      maxConcurrentRef.current = settings.maxConcurrentImages;
      setTimeoutSecs(settings.timeoutSecs);
      timeoutSecsRef.current = settings.timeoutSecs;
      setExecutionMode(settings.executionMode);
      executionModeRef.current = settings.executionMode;
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.imagegenLoadError", {
              defaultValue: "Failed to load image generation settings",
            }),
      );
    } finally {
      setIsLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  /** 将渠道数组写入存储（即时保存，与 API 设置交互一致）。 */
  const persistChannels = async (
    next: ImageGenChannelValue[],
    successMessage?: string,
  ): Promise<boolean> => {
    setIsSaving(true);
    setError("");
    try {
      await window.snow.setSystemSetting(
        IMAGE_GEN_SETTING_NAME,
        IMAGE_GEN_SETTING_CODE,
        toImageGenSettingsJson({
          channels: next,
          maxConcurrentImages: maxConcurrentRef.current,
          timeoutSecs: timeoutSecsRef.current,
          executionMode: executionModeRef.current,
        }),
      );
      setChannels(next);
      void refreshDrawingModelCapabilities();
      if (successMessage) {
        setStatus(successMessage);
      }
      return true;
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.imagegenSaveError", {
              defaultValue: "Failed to save image generation settings",
            }),
      );
      return false;
    } finally {
      setIsSaving(false);
    }
  };

  /** 更新最大并发生成数（收敛到允许范围后立即保存）。 */
  const updateMaxConcurrent = async (rawValue: number) => {
    if (isSaving) {
      return;
    }
    const { min, max } = IMAGE_GEN_MAX_CONCURRENT_RANGE;
    const next = Math.min(max, Math.max(min, Math.round(rawValue)));
    setMaxConcurrent(next);
    maxConcurrentRef.current = next;
    await persistChannels(channels);
  };

  /** 更新生图请求超时（秒，收敛到允许范围后立即保存）。 */
  const updateTimeoutSecs = async (rawValue: number) => {
    if (isSaving) {
      return;
    }
    const { min, max } = IMAGE_GEN_TIMEOUT_RANGE;
    const next = Math.min(max, Math.max(min, Math.round(rawValue)));
    setTimeoutSecs(next);
    timeoutSecsRef.current = next;
    await persistChannels(channels);
  };

  /** 更新生图执行模式（立即保存）。 */
  const updateExecutionMode = async (mode: ImageGenExecutionMode) => {
    if (isSaving) {
      return;
    }
    setExecutionMode(mode);
    executionModeRef.current = mode;
    await persistChannels(channels);
  };

  /** 渠道显示名（name 留空回退协议默认名）。 */
  const channelLabel = (channel: ImageGenChannelValue): string => {
    if (channel.name.trim()) {
      return channel.name.trim();
    }
    return defaultChannelName(channel.provider);
  };

  /** 协议默认名（名称留空时的回退）。 */
  const defaultChannelName = (provider: ImageGenProvider): string => {
    if (provider === "gemini") {
      return t("settings.imagegenChannelGemini", {
        defaultValue: "Google Gemini",
      });
    }
    if (provider === "novelai") {
      return t("settings.imagegenProviderNovelai", {
        defaultValue: "NovelAI",
      });
    }
    if (provider === "comfyui") {
      return t("settings.imagegenChannelComfyui", {
        defaultValue: "ComfyUI (local)",
      });
    }
    return t("settings.imagegenChannelOpenai", {
      defaultValue: "OpenAI",
    });
  };

  /** 本地 ComfyUI 的端点（留空回退 ComfyUI 默认端口）。 */
  const comfyBaseUrl = (): string =>
    draft?.baseUrl.trim() || "http://127.0.0.1:8188";

  /** 已绑定的工作流在库里的名字（老配置存的是绝对路径 → 归一成文件名）。 */
  const comfyBoundName = (identifier?: string): string => {
    const value = (identifier ?? "").trim();
    if (!value || value.startsWith("{")) {
      return "";
    }
    const known = comfyWorkflowChoiceById.get(value.toLowerCase());
    if (known) {
      return known.label;
    }
    const entry = comfyLibrary.find(
      (item) => item.path === value || item.name === value,
    );
    return entry?.name ?? value;
  };

  /** 逻辑标识 → 实际解析结果（仅供用户确认，解析本身在 Rust 侧）。 */
  const comfyResolvedPath = (identifier?: string): string => {
    const value = (identifier ?? "").trim();
    if (!value) {
      return "";
    }
    if (value.startsWith("{")) {
      return "内联 JSON";
    }
    const known = comfyWorkflowChoiceById.get(value.toLowerCase());
    if (known) {
      return known.binding;
    }
    const entry = comfyLibrary.find(
      (item) => item.name === value || item.path === value,
    );
    if (entry) {
      return entry.path;
    }
    return comfyWorkflows.includes(value)
      ? `ComfyUI canvas · workflows/${value}`
      : "";
  };

  /**
   * 工作流下拉条目：**选项值 / 绑定标识 / 显示名** 分离。
   *
   * 画布与本地副本同名时不能再互相覆盖：两项都保留，副本用 `library::<path>`
   * 作为唯一值（显示名仍是文件名），绑定函数拿到的则是原始文件名/路径 +
   * 来源，不会因为「只传文件名」又被库优先命中。
   */
  type ComfyWorkflowChoiceEntry = {
    choice: Model;
    /** 真正交给绑定函数的标识（画布名 / 副本路径）。 */
    binding: string;
    /** 界面显示的文件名。 */
    label: string;
    source: "canvas" | "library";
  };

  const comfyWorkflowChoiceEntries = useMemo<ComfyWorkflowChoiceEntry[]>(() => {
    const entries: ComfyWorkflowChoiceEntry[] = [];
    const used = new Set<string>();
    const push = (
      binding: string,
      label: string,
      source: "canvas" | "library",
    ) => {
      if (!label.trim()) {
        return;
      }
      let id = label;
      if (used.has(id.toLowerCase())) {
        // 同名不同来源：保留两项，副本值带上路径保证唯一。
        id = `library::${binding}`;
      }
      let unique = id;
      let suffix = 2;
      while (used.has(unique.toLowerCase())) {
        unique = `${id}::${suffix}`;
        suffix += 1;
      }
      used.add(unique.toLowerCase());
      entries.push({
        choice: {
          id: unique,
          object: "workflow",
          created: 0,
          ownedBy: source === "canvas" ? "comfyui-canvas" : "comfyui-library",
        },
        binding,
        label,
        source,
      });
    };
    // 画布优先，但同名副本不丢弃（用唯一值区分），两者都能单独选中。
    for (const name of comfyWorkflows) {
      push(name, name, "canvas");
    }
    for (const entry of comfyLibrary) {
      push(entry.path || entry.name, entry.name, "library");
    }
    return entries;
  }, [comfyLibrary, comfyWorkflows]);

  const comfyWorkflowChoices = useMemo<Model[]>(
    () => comfyWorkflowChoiceEntries.map((entry) => entry.choice),
    [comfyWorkflowChoiceEntries],
  );

  const comfyWorkflowChoiceById = useMemo(() => {
    const map = new Map<string, ComfyWorkflowChoiceEntry>();
    for (const entry of comfyWorkflowChoiceEntries) {
      map.set(entry.choice.id.toLowerCase(), entry);
    }
    return map;
  }, [comfyWorkflowChoiceEntries]);

  /** 唯一值与显示名不同的条目（同名副本）→ 组合框按此显示文件名。 */
  const comfyWorkflowLabelById = useMemo(() => {
    const map: Record<string, string> = {};
    for (const entry of comfyWorkflowChoiceEntries) {
      if (entry.choice.id !== entry.label) {
        map[entry.choice.id] = entry.label;
        // 绑定后可能存的是路径（同名副本），输入框仍要显示文件名。
        map[entry.binding] = entry.label;
      }
    }
    return map;
  }, [comfyWorkflowChoiceEntries]);

  /**
   * 模型下拉条目：模型 ID 形态 + 原始工作流标识 + 来源。
   *
   * 同名不同来源（画布 `foo.json` 与副本 `foo.api.json`）不能丢任何一项：
   * 副本用 `.api` 后缀区分；选中时把**来源与原始文件名**一起交给绑定函数，
   * 避免只传文件名时解析又优先命中本地库。
   */
  const comfyModelChoiceEntries = useMemo(() => {
    const entries: Array<{
      model: Model;
      workflowId: string;
      source: "canvas" | "library";
      /** 同名副本：绑定后需要存路径，下拉才能如实高亮「已导入」项。 */
      storeAsPath: boolean;
    }> = [];
    const used = new Set<string>();
    for (const entry of comfyWorkflowChoiceEntries) {
      const baseId = comfyModelIdFromWorkflow(entry.label);
      if (!baseId) {
        continue;
      }
      let modelId = baseId;
      if (used.has(modelId.toLowerCase())) {
        modelId = `${baseId}.api`;
      }
      let unique = modelId;
      let suffix = 2;
      while (used.has(unique.toLowerCase())) {
        unique = `${modelId}-${suffix}`;
        suffix += 1;
      }
      used.add(unique.toLowerCase());
      entries.push({
        model: { ...entry.choice, id: unique },
        workflowId: entry.binding,
        source: entry.source,
        storeAsPath:
          entry.source === "library" && entry.choice.id !== entry.label,
      });
    }
    return entries;
  }, [comfyWorkflowChoiceEntries]);

  const comfyModelChoices = useMemo(
    () => comfyModelChoiceEntries.map((entry) => entry.model),
    [comfyModelChoiceEntries],
  );

  const comfyModelChoiceById = useMemo(() => {
    const map = new Map<string, (typeof comfyModelChoiceEntries)[number]>();
    for (const entry of comfyModelChoiceEntries) {
      map.set(entry.model.id.toLowerCase(), entry);
    }
    return map;
  }, [comfyModelChoiceEntries]);

  /** 工作流标识的来源：canvas = ComfyUI 画布；library = Snow 已导入副本。 */
  const comfyWorkflowSource = (
    identifier?: string,
  ): "canvas" | "library" | "inline" | "" => {
    const value = (identifier ?? "").trim();
    if (!value) {
      return "";
    }
    if (value.startsWith("{")) {
      return "inline";
    }
    const known = comfyWorkflowChoiceById.get(value.toLowerCase());
    if (known) {
      return known.source;
    }
    const key = value.toLowerCase();
    if (comfyWorkflows.some((name) => name.toLowerCase() === key)) {
      return "canvas";
    }
    if (
      comfyLibrary.some(
        (entry) =>
          entry.name.toLowerCase() === key || entry.path.toLowerCase() === key,
      )
    ) {
      return "library";
    }
    return "";
  };

  /** 模型 ID → 来源分组（canvas / library），供下拉分组与徽标使用。 */
  const comfyModelSourceByModelId = useMemo(() => {
    const map = new Map<string, "canvas" | "library">();
    for (const entry of comfyModelChoiceEntries) {
      map.set(entry.model.id.toLowerCase(), entry.source);
    }
    return map;
  }, [comfyModelChoiceEntries]);

  const comfyModelSourceHints = useMemo(
    () =>
      comfyModelChoices.map((choice) => ({
        id: choice.id,
        alias:
          comfyModelSourceByModelId.get(choice.id.toLowerCase()) === "canvas"
            ? t("settings.imagegenComfySourceCanvas", {
                defaultValue: "ComfyUI 画布",
              })
            : t("settings.imagegenComfySourceLibrary", {
                defaultValue: "Snow 已导入",
              }),
      })),
    [comfyModelChoices, comfyModelSourceByModelId, t],
  );

  const comfyModelGroups = useMemo(() => {
    const groups: Record<string, string> = {};
    for (const choice of comfyModelChoices) {
      groups[choice.id.toLowerCase()] =
        comfyModelSourceByModelId.get(choice.id.toLowerCase()) ?? "library";
    }
    return groups;
  }, [comfyModelChoices, comfyModelSourceByModelId]);

  const comfyModelGroupOrder = useMemo(
    () => [
      {
        key: "canvas",
        label: t("settings.imagegenComfySourceCanvas", {
          defaultValue: "ComfyUI 画布",
        }),
      },
      {
        key: "library",
        label: t("settings.imagegenComfySourceLibrary", {
          defaultValue: "Snow 已导入",
        }),
      },
    ],
    [t],
  );

  const comfyWorkflowSourceHints = useMemo(
    () =>
      comfyWorkflowChoices.map((choice) => ({
        id: choice.id,
        alias:
          choice.ownedBy === "comfyui-canvas"
            ? t("settings.imagegenComfySourceCanvas", {
                defaultValue: "ComfyUI 画布",
              })
            : t("settings.imagegenComfySourceLibrary", {
                defaultValue: "Snow 已导入",
              }),
      })),
    [comfyWorkflowChoices, t],
  );

  const comfyWorkflowGroups = useMemo(() => {
    const groups: Record<string, string> = {};
    for (const choice of comfyWorkflowChoices) {
      groups[choice.id.toLowerCase()] =
        choice.ownedBy === "comfyui-canvas" ? "canvas" : "library";
    }
    return groups;
  }, [comfyWorkflowChoices]);

  /** 渠道级选择：库内直接绑定；画布则拉取 + 转换后绑定。来源显式传递。 */
  const pickComfyChannelWorkflow = (identifier: string) => {
    const raw = identifier.trim();
    if (!raw) {
      return;
    }
    const picked = comfyWorkflowChoiceById.get(raw.toLowerCase());
    if (!picked) {
      // 自由输入（例如直接贴一个工作流标识）：只记录，不发起转换。
      updateDraft("workflow", raw);
      return;
    }
    void bindComfyWorkflow(
      picked.binding,
      { kind: "channel" },
      picked.source,
      picked.source === "library" && picked.choice.id !== picked.label,
    );
  };

  /**
   * ComfyUI 的「模型」就是工作流：选中即同时写入 model 与 workflow。
   *
   * 这样 agent 侧 `imagegen-generate(model: "anima-t2i")` 拿到的就是工作流名，
   * 不需要用户再维护一份「模型 → 工作流」的映射。
   */
  const pickComfyModel = (identifier: string) => {
    const raw = identifier.trim();
    // 菜单值 = 模型条目的 id（同名副本已用 `.api` 区分）；来源必须从条目取，
    // 不能再按「模型 ID → 第一个匹配」重找——那会把画布项解析成旧副本。
    const picked = comfyModelChoiceById.get(raw.toLowerCase());
    // 已发布预设换图不改路由，旧调用方仍以 model 定位。
    const preserveRoute =
      activeModelItem.taskContract?.profile ||
      reviewedProfiles.has(activeModelItem.id);
    const nextId = preserveRoute
      ? activeModelItem.model
      : (picked?.model.id ?? comfyModelIdFromWorkflow(raw));
    if (
      nextId &&
      nextId !== activeModelItem.model &&
      findDuplicateModelIndex(nextId) !== -1
    ) {
      setError(
        t("settings.imagegenModelDuplicateEdit", {
          defaultValue:
            "Model {model} already exists in this channel. Each model ID can only be configured once — edit the existing one instead.",
        }).replace("{model}", nextId),
      );
      return;
    }
    if (nextId) {
      // 只有自由输入才立即改 ID：它不经过异步解析，不存在半成品状态。
      if (!picked) {
        updateModelItemAt(safeModelIndex, "model", nextId);
      }
    }
    if (!picked) {
      // 自由输入（例如直接贴一个工作流标识）→ 只写 workflow。
      updateActiveModelItem("workflow", raw);
      return;
    }
    void bindComfyWorkflow(
      picked.workflowId,
      {
        kind: "model",
        // 只认内部 ID：解析期间删除/重排页签时，写入仍能落到正确的那一项。
        itemId: advancedJsonKey(activeModelItem, safeModelIndex),
        // ID 在解析成功后与 workflow 同一次写入，失败则原项不动。
        nextModelId: nextId || undefined,
      },
      picked.source,
      picked.storeAsPath,
    );
  };

  /**
   * 拉取 ComfyUI 自己保存的画布工作流（`/userdata/workflows`）+ 本地工作流库。
   *
   * `force = false` 时**只拉一次**：下拉每次展开都会调 `onRequestModels`，
   * 若每次都发请求，就会出现「点一下列表 → loading 行插进来 → 列表重建」
   * 的莫名闪烁。手动点「刷新列表」才传 force。
   */
  const refreshComfyWorkflows = async (force = false): Promise<boolean> => {
    const endpoint = comfyBaseUrl();
    if (comfyBusy || (!force && comfyLoadedAt === endpoint)) {
      return false;
    }
    const seq = comfyWorkflowsSeqRef.current + 1;
    comfyWorkflowsSeqRef.current = seq;
    const endpointKey = comfyEndpointKey(endpoint);
    setComfyBusy(true);
    if (force) {
      setComfyMessage("");
    }
    try {
      const raw = await window.snow.listComfyuiWorkflows(comfyBaseUrl());
      // 地址已切走 / 有更新的刷新：这份结果属于旧地址，直接丢弃。
      if (
        !shouldApplyComfyDirectory(
          seq,
          comfyWorkflowsSeqRef.current,
          endpointKey,
          comfyEndpointRef.current,
        )
      ) {
        return false;
      }
      const parsed = JSON.parse(raw) as {
        workflows?: string[];
        canvas?: string[];
        library?: { name: string; path: string }[];
        /** 画布列表失败原因（服务未启动 / 地址错误 / 认证失败）。 */
        canvasError?: string | null;
      };
      const canvas = parsed.canvas ?? parsed.workflows ?? [];
      const library = parsed.library ?? [];
      // 内容没变就不换引用：否则每次刷新都会让整份下拉重建（看起来像闪一下）。
      setComfyWorkflows((prev) =>
        prev.length === canvas.length &&
        prev.every((name, index) => name === canvas[index])
          ? prev
          : canvas,
      );
      setComfyLibrary((prev) =>
        prev.length === library.length &&
        prev.every(
          (entry, index) =>
            entry.name === library[index].name &&
            entry.path === library[index].path,
        )
          ? prev
          : library,
      );
      setComfyLoadedAt(endpoint);
      // 画布列表失败与「目录为空」是两回事：服务没开必须显示原因，
      // 而不是让用户以为 ComfyUI 里没有工作流。
      const summary = parsed.canvasError
        ? `${t("settings.imagegenComfyCanvasError", {
            defaultValue: "ComfyUI 画布工作流列表失败",
          })}: ${parsed.canvasError}${
            library.length ? ` · ${library.length} library` : ""
          }`
        : canvas.length || library.length
          ? `${t("settings.imagegenComfyFound", {
              defaultValue: "Workflows found",
            })}: ${library.length} library · ${canvas.length} canvas`
          : t("settings.imagegenComfyEmpty", {
              defaultValue: "ComfyUI 没有画布工作流，工作流库也是空的。",
            });
      setComfyMessage((prev) => (prev === summary ? prev : summary));
      return true;
    } catch (error) {
      if (seq !== comfyWorkflowsSeqRef.current) {
        return false;
      }
      const message = error instanceof Error ? error.message : String(error);
      setComfyMessage((prev) => (prev === message ? prev : message));
      return false;
    } finally {
      // 只有最新一代刷新有权结束 loading；旧请求不能把新一代的转圈关掉。
      if (seq === comfyWorkflowsSeqRef.current) {
        setComfyBusy(false);
      }
    }
  };

  /**
   * 地址变化（含打开编辑器时的初值）：先作废旧结论，再探测，连上后才刷新。
   *
   * 旧画布目录与旧预检属于旧地址，不能留在已经离线的 B 地址下面继续显示
   * 「预检通过」；探测失败时保持空目录，只显示「无法连接」。
   */
  useEffect(() => {
    if (!editorOpen || draft?.provider !== "comfyui") {
      return;
    }
    const endpoint = comfyEndpointKey(draft.baseUrl);
    if (comfyEndpointRef.current !== endpoint) {
      comfyEndpointRef.current = endpoint;
      editorGeneration.current++;
      comfyBindingRef.current = false;
      setComfyBinding(false);
      setComfyMessage("");
      setNewApp(null);
      // 旧请求一并作废：迟到的探测/预检/目录结果不能再写回新地址。
      comfyServiceSeqRef.current += 1;
      comfyReadinessSeqRef.current += 1;
      comfyWorkflowsSeqRef.current += 1;
      setComfyBusy(false);
      setComfyWorkflows([]);
      setComfyLibrary([]);
      setComfyLoadedAt(null);
      setComfyReadiness(null);
      setComfyReadinessFor("");
      setObservedHashes(new Map());
    }
    const timer = window.setTimeout(() => {
      void recheckComfyService(draft.baseUrl);
    }, 500);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editorOpen, draft?.provider, draft?.baseUrl]);

  /**
   * 迟到的预检结果写回：**只**写 `paramsSchema`，且必须确认「还是同一项、
   * 还绑着同一个工作流」。
   *
   * 画布路径的预检是异步的；期间用户可能删除该页签、重排列表，或在同一页签
   * 上换绑别的工作流。只按数组下标盲写会把 A 的契约盖到 B 上，还会把 B 的
   * `workflow` 改回 A —— 因此这里核对内部 ID 与工作流标识两个条件。
   */
  const patchComfyContractIfCurrent = (
    target: ComfyBindTarget,
    identifier: string,
    contractJson: string,
  ) => {
    const contract = contractJson.trim();
    const wanted = identifier.trim();
    if (!contract || !wanted) {
      return;
    }
    setDraft((prev) => {
      if (!prev) return prev;
      if (target.kind === "channel") {
        if ((prev.workflow ?? "").trim() !== wanted) {
          return prev; // 渠道级工作流已被换掉
        }
        return { ...prev, paramsSchema: contract };
      }
      const list = normalizeModelList(prev).map((item) => ({ ...item }));
      const index = list.findIndex(
        (item, position) => advancedJsonKey(item, position) === target.itemId,
      );
      if (index < 0) {
        return prev; // 页签已删除
      }
      if ((list[index].workflow ?? "").trim() !== wanted) {
        return prev; // 同一页签已换绑到别的工作流
      }
      list[index] = { ...list[index], paramsSchema: contract };
      return { ...prev, models: list };
    });
  };

  /**
   * 把「已解析成功」的绑定一次性写进目标位置（解析失败不会走到这里）。
   *
   * 模型项必须按**内部 ID** 定位并在同一次 `setDraft` 里改完，不能用请求发出前
   * 算好的下标：解析是异步的，期间删除某个页签会让后面的项前移，
   * `[A, B, C]` 里给 B 换绑、中途删掉 B，按旧下标写入就把 C 的工作流换成了 B 的，
   * 还顺手清掉了 C 的 `paramMap`。目标项已消失时整批结果丢弃。
   */
  const writeComfyBinding = (
    target: ComfyBindTarget,
    identifier: string,
    contractJson?: string,
  ): void => {
    const contract = contractJson?.trim() ?? "";
    if (target.kind === "channel") {
      updateDraft("workflow", identifier);
      // 留空 = 出图时从工作流图自动推导参数落点。
      updateDraft("paramMap", "");
      // 渠道级契约：绘图台据此只显示这张图真正暴露的参考图/seed 入口。
      if (contract) {
        updateDraft("paramsSchema", contract);
      }
      return;
    }
    setDraft((prev) => {
      if (!prev) return prev;
      const list = normalizeModelList(prev).map((item) => ({ ...item }));
      const index = list.findIndex(
        (item, position) => advancedJsonKey(item, position) === target.itemId,
      );
      if (index < 0) {
        // 页签已删除（或已被顶替）：整批结果作废，绝不落到相邻项上。
        return prev;
      }
      const patched = applyComfyBindingToChannel(list, prev.model, index, {
        workflow: identifier,
        nextModelId: target.nextModelId,
        contractJson: contract,
      });
      if (
        list[index].taskContract?.profile ||
        list[index].workflow?.trim() === identifier.trim()
      ) {
        patched.models[index].paramMap = list[index].paramMap;
      }
      return {
        ...prev,
        // 换绑的是默认项时，默认指针必须跟到新 ID；否则保存会回退到第一项。
        model: patched.defaultModel ?? prev.model,
        models: patched.models,
      };
    });
  };

  /**
   * 解析一个工作流：**只读**，不写草稿。
   *
   * 库内的工作流直接 describe；画布工作流先转成 API 格式（落进库）再 describe。
   * 失败会抛错，调用方据此把「没绑成」原样保留 —— 这是「绑定失败不留下半成品
   * 页签」的唯一保证点。
   */
  const resolveComfyWorkflow = async (
    raw: string,
    source: ComfyWorkflowSourceKind,
    agentControls: string,
    taskContract: string,
    storeAsPath = false,
  ): Promise<ResolvedComfyWorkflow> => {
    // 来源显式时不再「先找库」：画布项指向 ComfyUI 当前内容，副本项指向本地文件。
    // 只有自由输入（auto）才保留旧的「库优先、画布兜底」顺序。
    const entry =
      source === "canvas"
        ? undefined
        : comfyLibrary.find((item) => item.name === raw || item.path === raw);
    if (entry) {
      const described = await window.snow.describeComfyuiWorkflow(
        entry.path ?? raw,
        comfyBaseUrl(),
        // 换工作流后旧 paramMap 立即作废（节点可能完全不同），紧接着会清空它，
        // 因此不参与本次推导。
        undefined,
        // agentControls 是用户意图而不是节点信息：必须参与推导。否则设置页
        // 显示的可写性（exposure）与执行时真正生效的策略不一致。
        agentControls,
        // taskContract 决定「无法识别的自定义输出」能否按图片放行：与执行侧同规则。
        taskContract,
      );
      const parsed = JSON.parse(described) as {
        paramsHint?: string;
        contractJson?: string;
        nodeCount?: number;
        readiness?: unknown;
      };
      return {
        // 同名画布/副本并存时，文件名无法区分来源：存路径，执行侧仍能解析，
        // 下拉也能据此如实高亮「已导入」那一项。
        identifier: storeAsPath ? entry.path : entry.name,
        source: "library",
        contractJson: parsed.contractJson,
        message: `${entry.name} · ${parsed.nodeCount ?? 0} nodes${
          parsed.paramsHint ? ` — ${parsed.paramsHint}` : ""
        }`,
        readiness: parsed.readiness,
      };
    }
    // 显式选了副本却找不到文件：不能退回画布（那会悄悄换成另一张图）。
    if (source === "library") {
      throw new Error(
        t("settings.imagegenComfyCopyMissing", {
          defaultValue:
            "本地工作流副本不存在或已被删除：{{name}}；请重新选择或从画布重新导入。",
          values: { name: raw },
        }),
      );
    }
    const canvas =
      comfyWorkflows.find((name) => name.toLowerCase() === raw.toLowerCase()) ??
      raw;
    const converted = await window.snow.convertComfyuiWorkflow(
      comfyBaseUrl(),
      canvas,
    );
    const parsed = JSON.parse(converted) as {
      savedName?: string;
      contractJson?: string;
      warnings?: string[];
    };
    // 绑定库里转换好的副本（只存文件名，路径由 Rust 解析）。
    const identifier = parsed.savedName ?? canvas;
    return {
      identifier,
      source: "canvas",
      contractJson: parsed.contractJson,
      message: parsed.warnings?.length
        ? `${canvas} — ${parsed.warnings.join(" | ")}`
        : `${t("settings.imagegenComfyConverted", {
            defaultValue: "Workflow converted",
          })}: ${identifier}`,
    };
  };

  /**
   * 解析成功后的收尾：记状态、记预检，必要时按策略重算契约。
   *
   * 画布路径的转换结果不知道 agentControls / taskContract，必须再算一次；
   * 重算结果是**迟到**的，只能通过 `patchComfyContractIfCurrent` 写回。
   */
  const applyResolvedComfyWorkflow = (
    target: ComfyBindTarget,
    resolved: ResolvedComfyWorkflow,
    agentControls: string,
    taskContract: string,
  ) => {
    const source =
      target.kind === "model"
        ? currentModelList.find((m) => m.id.trim() === target.itemId)
        : undefined;
    const keepMap =
      source?.taskContract?.profile ||
      source?.workflow?.trim() === resolved.identifier.trim();
    const effectiveMap =
      target.kind === "channel"
        ? ""
        : comfyItemParamMap(keepMap ? source : undefined);
    const owner =
      target.kind === "channel"
        ? resolved.identifier
        : profileKey(
            {
              ...source,
              id: target.itemId,
              model:
                target.nextModelId ??
                source?.model ??
                comfyModelIdFromWorkflow(resolved.identifier),
            },
            resolved.identifier,
            effectiveMap,
            comfyEndpointKey(draft?.baseUrl),
            draft ?? undefined,
          );
    setComfyMessage(resolved.message);
    if (resolved.source === "library" && !effectiveMap) {
      applyComfyReadiness(owner, resolved.readiness);
      return;
    }
    void refreshComfyReadiness(
      resolved.identifier,
      comfyBaseUrl(),
      effectiveMap,
      agentControls,
      taskContract,
      owner,
      (snapshot) => {
        if (snapshot.contractJson?.trim()) {
          patchComfyContractIfCurrent(
            target,
            resolved.identifier,
            withContractReadiness(snapshot.contractJson, snapshot.readiness),
          );
        }
      },
    );
  };

  /**
   * 按工作流标识绑定到**已有**目标：先解析、后落盘。
   *
   * 渠道级下拉与模型级下拉都走这里。解析失败时草稿保持原状（不写 workflow、
   * 不清 paramMap），只把原因留在状态行。
   */
  const bindComfyWorkflow = async (
    identifier: string,
    target: ComfyBindTarget,
    source: ComfyWorkflowSourceKind = "auto",
    storeAsPath = false,
  ) => {
    const raw = identifier.trim();
    if (!raw || comfyBindingRef.current) {
      return;
    }
    // agentControls / taskContract 属于**模型项**：只按内部 ID 取。下标在解析
    // 期间会漂移（删掉前面的页签，后面整体前移），拿它回退会取到隔壁项的策略，
    // 预检结论与执行侧不一致；目标项已不在列表时按「未声明」处理。
    const policyItem =
      target.kind === "model"
        ? currentModelList.find(
            (item, position) =>
              advancedJsonKey(item, position) === target.itemId,
          )
        : undefined;
    const agentControls = formatJsonObject(policyItem?.agentControls);
    const taskContract = formatJsonObject(policyItem?.taskContract);

    const generation = editorGeneration.current;
    const endpoint = comfyEndpointKey(draft?.baseUrl);
    // updater 只能保护草稿写入；提示、预检和错误也必须属于仍存在的绑定目标。
    const isCurrentBinding = () => {
      const current = committedDraftRef.current;
      if (
        generation !== editorGeneration.current ||
        endpoint !== comfyEndpointRef.current ||
        current?.provider !== "comfyui" ||
        current.id !== draft?.id ||
        comfyEndpointKey(current.baseUrl) !== endpoint
      )
        return false;
      return (
        target.kind === "channel" ||
        normalizeModelList(current).some(
          (item, position) => advancedJsonKey(item, position) === target.itemId,
        )
      );
    };
    comfyBindingRef.current = true;
    setComfyBinding(true);
    setComfyMessage("");
    try {
      const resolved = await resolveComfyWorkflow(
        raw,
        source,
        agentControls,
        taskContract,
        storeAsPath,
      );
      if (!isCurrentBinding()) return;
      // 写入时仍在 updater 内按内部 ID 复核，防止后续排队的草稿更新挪走目标。
      writeComfyBinding(target, resolved.identifier, resolved.contractJson);
      applyResolvedComfyWorkflow(target, resolved, agentControls, taskContract);
    } catch (error) {
      if (!isCurrentBinding()) return;
      // 解析失败 = 没绑成：草稿原封不动，只报告原因。
      setComfyMessage(error instanceof Error ? error.message : String(error));
    } finally {
      if (generation === editorGeneration.current) {
        comfyBindingRef.current = false;
        setComfyBinding(false);
      }
    }
  };

  /** 记录一次预检结果；只有拿到合法 readiness 才更新，不伪造「已就绪」。 */
  const applyComfyReadiness = (workflow: string, raw: unknown) => {
    const parsed = parseComfyReadiness(raw);
    if (!parsed) {
      return;
    }
    // 同步结果本身就代表更新一代：任何还在路上的旧请求都作废。
    comfyReadinessSeqRef.current += 1;
    setComfyReadiness(parsed);
    setComfyReadinessFor(workflow);
  };

  /**
   * 补一次只读预检：地址/工作流/覆写参数由调用方显式传入，不读旧渲染闭包。
   *
   * 预检与契约快照必须一起刷新：`describe_comfyui_workflow` 会按当前
   * agentControls / taskContract 重算 exposure，只更新状态不更新快照的话，
   * 绘图台读到的还是绑定那一刻的无策略结论（锁定 seed 照常显示）。
   */
  const refreshComfyReadiness = async (
    workflow: string,
    baseUrl: string,
    paramMapJson?: string,
    agentControlsJson?: string,
    taskContractJson?: string,
    owner = workflow.trim(),
    applySnapshot?: (payload: {
      contractJson?: string;
      paramMapJson?: string;
      readiness?: ComfyReadiness;
    }) => void,
  ) => {
    const name = workflow.trim();
    if (!name) {
      return;
    }
    const seq = comfyReadinessSeqRef.current + 1;
    comfyReadinessSeqRef.current = seq;
    try {
      const raw = await window.snow.describeComfyuiWorkflow(
        name,
        baseUrl.trim() || "http://127.0.0.1:8188",
        paramMapJson?.trim() || undefined,
        agentControlsJson,
        taskContractJson,
      );
      if (seq !== comfyReadinessSeqRef.current) {
        return; // 已切到别的工作流/渠道，丢弃过期结果
      }
      const parsed = JSON.parse(raw) as {
        readiness?: unknown;
        contractJson?: string;
        paramMapJson?: string;
        workflowHash?: string;
      };
      const hash = parsed.workflowHash;
      if (typeof hash === "string" && hash)
        setObservedHashes((prev) => new Map(prev).set(name, hash));
      const readiness = parseComfyReadiness(parsed.readiness);
      if (!readiness) {
        return;
      }
      setComfyReadiness(readiness);
      setComfyReadinessFor(owner);
      // 快照跟着策略走：用户改权限后必须重算，否则绘图台与执行侧说法不一致。
      if (parsed.contractJson?.trim()) {
        applySnapshot?.({
          contractJson: parsed.contractJson,
          paramMapJson: parsed.paramMapJson,
          readiness,
        });
      }
    } catch {
      // 预检失败不阻断编辑：连接/解析问题会在 readiness 的 warning 或刷新提示里呈现。
    }
  };

  /**
   * 只探测 ComfyUI 是否在线（`/system_stats`）。
   *
   * 与工作流预检解耦：服务没启动时这里给出「无法连接」，工作流卡片仍然
   * 可以按本地副本展示；两者混在一起时，用户只会看到含糊的「尚未检查」。
   */
  const checkComfyService = async (
    baseUrl: string,
  ): Promise<ComfyServiceProbeStatus> => {
    const seq = comfyServiceSeqRef.current + 1;
    comfyServiceSeqRef.current = seq;
    setComfyService({ status: "checking" });
    try {
      const raw = await window.snow.checkComfyuiService(baseUrl);
      if (seq !== comfyServiceSeqRef.current) {
        // 已被更新一代取代：不代表当前地址连不上。
        return "stale";
      }
      const parsed = JSON.parse(raw) as {
        connected?: boolean;
        error?: string;
        version?: string;
      };
      const connected = parsed.connected === true;
      setComfyService(
        connected
          ? { status: "connected", version: parsed.version }
          : { status: "unreachable", message: parsed.error },
      );
      return connected ? "connected" : "unreachable";
    } catch (error) {
      if (seq !== comfyServiceSeqRef.current) {
        return "stale";
      }
      setComfyService({
        status: "unreachable",
        message: error instanceof Error ? error.message : String(error),
      });
      return "unreachable";
    }
  };

  /**
   * 探测 + 目录 + 预检：自动检测与手动「重新检测」共用同一条流程。
   *
   * 每个 await 之后都重新确认「整条流程仍属于当前地址」：
   * - stale 的探测只退出，不清空、不发预检；
   * - 只有当前地址确实连不上才清空画布与预检（本地副本保留）。
   */
  const recheckComfyService = async (baseUrl: string): Promise<void> => {
    const endpointKey = comfyEndpointKey(baseUrl);
    if (comfyEndpointRef.current !== endpointKey) {
      return;
    }
    const ownerSeq = comfyReadinessSeqRef.current;
    const status = await checkComfyService(baseUrl);
    if (
      shouldClearComfyStateAfterProbe(
        status,
        endpointKey,
        comfyEndpointRef.current,
      )
    ) {
      comfyWorkflowsSeqRef.current++;
      setComfyWorkflows([]);
      setComfyLoadedAt(null);
      setComfyBusy(false);
      if (ownerSeq !== comfyReadinessSeqRef.current) return;
      setComfyReadiness(null);
      setComfyReadinessFor("");
      setComfyBusy(false);
      return;
    }
    if (
      !shouldContinueComfyRecheck(status, endpointKey, comfyEndpointRef.current)
    ) {
      return;
    }
    const applied = await refreshComfyWorkflows(true);
    if (
      !applied ||
      ownerSeq !== comfyReadinessSeqRef.current ||
      comfyEndpointRef.current !== endpointKey
    ) {
      return;
    }
    const item = draft?.models?.[activeModelIndex];
    const workflow = comfyItemWorkflow(item);
    if (!workflow) {
      return;
    }
    void refreshComfyReadiness(
      workflow,
      baseUrl,
      comfyItemParamMap(item),
      formatJsonObject(item?.agentControls),
      formatJsonObject(item?.taskContract),
      item ? reviewKey(item) : workflow,
    );
  };

  /** 行内启停：与后端 is_usable 的模型和凭据要求对齐。 */
  const toggleEnabled = async (channel: ImageGenChannelValue) => {
    if (isSaving) {
      return;
    }
    const hasModel =
      channel.model.trim() !== "" ||
      (channel.models ?? []).some(
        (item) => item.enabled !== false && item.model.trim() !== "",
      );
    const requiresApiKey =
      channel.provider !== "comfyui" && !allowsEmptyKey(channel.requestOptions);
    if (!channel.enabled && channel.provider !== "comfyui") {
      if (
        channel.requestOptions?.baseUrlMode === "custom" &&
        !channel.baseUrl.trim()
      ) {
        setError(t("settings.decisionModelBaseUrlRequired"));
        return;
      }
      if (!hasModel && !requiresApiKey) {
        setError(t("settings.codebaseModelModelRequired"));
        return;
      }
    }
    if (
      !channel.enabled &&
      (!hasModel || (requiresApiKey && !channel.apiKey.trim()))
    ) {
      setError(
        requiresApiKey
          ? t("settings.imagegenToggleMissingModel", {
              defaultValue:
                "Configure an API key and a model for this channel before enabling it — the image generation tool only becomes available when a channel has both.",
            })
          : t("settings.imagegenToggleMissingWorkflow", {
              defaultValue:
                "Pick a ComfyUI workflow (and keep a model id) before enabling this channel.",
            }),
      );
      return;
    }
    const next = channels.map((item) =>
      item.id === channel.id ? { ...item, enabled: !item.enabled } : item,
    );
    await persistChannels(next);
  };

  /** 打开添加弹窗（无内置默认模型：模型 ID 与参数全部留空，由用户或模板填入）。 */
  const openAddEditor = () => {
    setError("");
    setStatus("");
    setComfyWorkflowPickerOpen(false);
    setComfyManageOpen(false);
    // 新草稿从空白开始：清掉上一个模型项残留的高级 JSON 文本/错误。
    resetProfileSession();
    setAdvancedJsonDrafts({});
    setAdvancedJsonErrors({});
    const index = channels.length;
    // 空白模型项：仅作为「多模型列表」的容器占位，所有参数留空，
    // 保持与 DEFAULT_IMAGE_GEN_CHANNEL「无内置默认模型」一致的原则。
    const initialModelItem: ImageGenModelItem = {
      id: "model-1",
      model: "",
      name: "",
      defaultSize: "",
      defaultQuality: "",
      supportedRatios: "",
      supportedResolutions: "",
      supportedThinking: "",
      customPrompt: "",
      enabled: true,
    };
    setDraft({
      ...DEFAULT_IMAGE_GEN_CHANNEL,
      id: generateChannelId("openai", index),
      enabled: true,
      models: [initialModelItem],
    });
    setActiveModelIndex(0);
    setIsNewChannel(true);
    setShowApiKey(false);
    setDraftModels([]);
    setDraftModelsError(null);
    setEditorOpen(true);
  };

  /** 打开编辑弹窗（把渠道配置规范化为多模型列表，并校正主模型一致性）。 */
  const openEditEditor = (
    channel: ImageGenChannelValue,
    selected?: number,
    action?: "select" | "edit" | "copy",
    manage = false,
  ) => {
    setError("");
    setStatus("");
    setComfyWorkflowPickerOpen(false);
    setComfyManageOpen(false);
    // 重新读入渠道：清掉上次编辑残留的高级 JSON 文本/错误，
    // 让两个 textarea 以磁盘里的结构化 object 重新 pretty-print。
    resetProfileSession();
    setAdvancedJsonDrafts({});
    setAdvancedJsonErrors({});
    const modelsList: ImageGenModelItem[] =
      channel.models && channel.models.length > 0
        ? channel.models.map((m, idx) => ({
            ...m,
            id: m.id || `model-${idx + 1}`,
            enabled: m.enabled !== false,
          }))
        : [
            {
              // 旧单模型数据：用渠道顶层字段合成一条模型项（无硬编码默认模型）
              id: "model-1",
              model: channel.model || "",
              name: "",
              defaultSize: channel.defaultSize || "",
              defaultQuality: channel.defaultQuality || "",
              supportedRatios: channel.supportedRatios || "",
              supportedResolutions: channel.supportedResolutions || "",
              supportedThinking: channel.supportedThinking || "",
              supportedQualities: channel.supportedQualities || "",
              customPrompt: channel.customPrompt || "",
              enabled: true,
            },
          ];

    // 主模型一致性校正：channel.model 必须在 modelsList 中命中，否则回退首个
    // 有模型 ID 的项（历史脏数据 / 手工编辑存储导致的不一致），并把该模型的
    // 参数同步回顶层兼容字段，避免「主模型指向不存在的 ID」。
    // 统一走 resolvePrimaryIndex：即使存在多个同 ID 模型项，也只有第一个被
    // 视为主模型，保证「一个渠道只有一个默认主模型」。
    const targetIndex = resolvePrimaryIndex(modelsList, channel.model);
    const primaryItem = modelsList[targetIndex];
    const syncedDraft: ImageGenChannelValue =
      channel.provider === "comfyui"
        ? {
            ...channel,
            models: modelsList,
            model: primaryItem?.model ?? channel.model,
          }
        : {
            ...channel,
            models: modelsList,
            model: primaryItem?.model ?? channel.model,
            // 模型项留空 = 继承渠道默认：空串必须按「未设置」处理，否则打开编辑
            // 就会把渠道默认值覆盖成空串。
            defaultSize:
              nonEmpty(primaryItem?.defaultSize) ?? channel.defaultSize,
            defaultQuality:
              nonEmpty(primaryItem?.defaultQuality) ?? channel.defaultQuality,
            supportedRatios:
              nonEmpty(primaryItem?.supportedRatios) ?? channel.supportedRatios,
            supportedResolutions:
              nonEmpty(primaryItem?.supportedResolutions) ??
              channel.supportedResolutions,
            supportedThinking:
              nonEmpty(primaryItem?.supportedThinking) ??
              channel.supportedThinking,
            supportedQualities:
              nonEmpty(primaryItem?.supportedQualities) ??
              channel.supportedQualities,
            customPrompt:
              nonEmpty(primaryItem?.customPrompt) ?? channel.customPrompt,
          };

    setDraft(syncedDraft);
    const selectedIndex =
      selected !== undefined && modelsList[selected] ? selected : targetIndex;
    const selectedItem = modelsList[selectedIndex];
    setComfyManageOpen(manage);
    if (action && action !== "select")
      setLaunch({ id: selectedItem.id, action, token: crypto.randomUUID() });
    if (channel.provider === "comfyui") {
      setReviewedProfiles(
        new Map(
          modelsList
            .filter((m) => m.taskContract?.profile)
            .map((item) => [
              item.id,
              {
                item,
                execution: profileExecutionKey(item, channel),
                key: profileKey(
                  item,
                  item.workflow?.trim() ||
                    channel.workflow?.trim() ||
                    item.model.trim(),
                  item.paramMap?.trim() || channel.paramMap?.trim() || "",
                  comfyEndpointKey(channel.baseUrl),
                  channel,
                ),
              },
            ]),
        ),
      );
    }
    // 预检按工作流缓存：先清掉上一张图的结论，再对当前工作流补一次只读检查。
    setComfyReadiness(null);
    setComfyReadinessFor("");
    if (syncedDraft.provider === "comfyui") {
      // 卡片等的是「当前模型项的实际绑定」：item.workflow > 渠道 workflow > 模型名。
      // 以前率先取渠道值/模型 ID，模型项自有工作流时会去查一个不存在的文件，
      // 异常被吞掉后只剩「尚未检查」。
      const workflow =
        (selectedItem?.workflow ?? "").trim() ||
        (syncedDraft.workflow ?? "").trim() ||
        (selectedItem?.model ?? "").trim();
      if (workflow) {
        void refreshComfyReadiness(
          workflow,
          // 显式传当前配置的地址：setDraft 尚未重渲染，读 comfyBaseUrl() 会拿到旧渠道地址。
          syncedDraft.baseUrl,
          (selectedItem?.paramMap ?? "").trim() || syncedDraft.paramMap,
          formatJsonObject(selectedItem?.agentControls),
          formatJsonObject(selectedItem?.taskContract),
          profileKey(
            selectedItem,
            workflow,
            selectedItem.paramMap?.trim() || syncedDraft.paramMap?.trim() || "",
            comfyEndpointKey(syncedDraft.baseUrl),
            syncedDraft,
          ),
          // 打开编辑器即按当前策略重算快照：绑定后被改过的权限不能留在旧结论上。
          (snapshot) => {
            if (
              selectedIndex === targetIndex &&
              snapshot.contractJson?.trim()
            ) {
              const contractJson = withContractReadiness(
                snapshot.contractJson,
                snapshot.readiness,
              );
              setDraft((previous) =>
                previous
                  ? { ...previous, paramsSchema: contractJson }
                  : previous,
              );
            }
          },
        );
      }
    }
    setActiveModelIndex(selectedIndex);
    setIsNewChannel(false);
    setShowApiKey(false);
    setDraftModels([]);
    setDraftModelsError(null);
    setEditorOpen(true);
  };

  /**
   * 切换模型页签：按**该页签自己的绑定**重跑预检。
   *
   * 只改下标不刷新，会让卡片继续展示上一项的结论（或者一直是「尚未检查」）。
   * 这里不写回契约快照：用户还没保存，按页签下标盲写容易把 A 的契约盖到 B 上。
   */
  const selectActiveModel = (index: number) => {
    setLaunch(null);
    setActiveModelIndex(index);
    setComfyWorkflowPickerOpen(false);
    if (!draft || draft.provider !== "comfyui") {
      return;
    }
    const item = draft.models?.[index];
    if (!item) {
      return;
    }
    const workflow = comfyItemWorkflow(item);
    comfyReadinessSeqRef.current++;
    setComfyReadiness(null);
    setComfyReadinessFor("");
    if (!workflow) {
      return;
    }
    void refreshComfyReadiness(
      workflow,
      draft.baseUrl,
      comfyItemParamMap(item),
      formatJsonObject(item.agentControls),
      formatJsonObject(item.taskContract),
      reviewKey(item),
    );
  };

  /** 关闭弹窗。 */
  const closeEditor = () => {
    if (draftSaving) {
      return;
    }
    setEditorOpen(false);
    invalidateComfy();
    setDraft(null);
  };

  /** 获取当前草稿的规范化多模型列表。 */
  const currentModelList = useMemo(
    (): ImageGenModelItem[] => (draft ? normalizeModelList(draft) : []),
    [draft],
  );

  const safeModelIndex = Math.min(
    Math.max(0, activeModelIndex),
    Math.max(0, currentModelList.length - 1),
  );
  const activeModelItem: ImageGenModelItem = currentModelList[
    safeModelIndex
  ] ?? {
    id: "fallback",
    model: draft?.model ?? "",
    enabled: true,
  };

  // 高级 JSON 文本：用户改过的原始文本优先；未改过时按结构化 object
  // pretty-print（读入即格式化，保存时只认 textarea 里的文本）。
  const activeJsonKey = advancedJsonKey(activeModelItem, safeModelIndex);
  const activeJsonDraft = advancedJsonDrafts[activeJsonKey];
  const agentControlsText =
    activeJsonDraft?.agentControls ??
    formatJsonObject(activeModelItem.agentControls);
  const taskContractText =
    activeJsonDraft?.taskContract ??
    formatJsonObject(activeModelItem.taskContract);
  const agentControlsError =
    advancedJsonErrors[activeJsonKey]?.agentControls ?? "";
  const taskContractError =
    advancedJsonErrors[activeJsonKey]?.taskContract ?? "";

  /**
   * 更新**指定索引**的模型项，若该模型为主模型，则自动同步渠道顶层兼容属性。
   *
   * 之所以带索引而不是只提供「更新当前 tab」：新增工作流的瞬间列表还没
   * 重渲染，按当前 tab 写入会把刚绑定的工作流写到上一个模型项上。绑定流程
   * 必须能指名道姓地写目标项。
   */
  const updateModelItemAt = (
    index: number,
    field: keyof ImageGenModelItem,
    value: unknown,
  ) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const list = normalizeModelList(prev).map((item) => ({ ...item }));
      const idx = Math.min(Math.max(0, index), Math.max(0, list.length - 1));
      const current = list[idx] ?? { id: `model-${idx}`, model: "" };
      // 必须在覆盖字段之前判定「是否主模型」：若在之后判定，编辑主模型的
      // model 字段时 updatedItem.model（新值）≠ prev.model（旧值），会导致
      // 主模型判定失败、顶层 model 停留在旧 ID（渠道主模型指向不存在的 ID）。
      // 统一走 resolvePrimaryIndex，保证多 tab 同 ID 时只有唯一主模型。
      const wasPrimary = idx === resolvePrimaryIndex(list, prev.model);
      let updatedItem: ImageGenModelItem = {
        ...current,
        [field]: value,
      };
      // 修改模型 ID 时按内置能力库自动填充能力字段（纯函数，用户手改过的
      // 值不会被覆盖，见 applyCapability 的「未定制」判定）。
      if (field === "model") {
        if (updatedItem.model !== current.model) {
          updatedItem.defaultComplexity = "";
          updatedItem.defaultOutputFormat = "";
        }
        updatedItem = applyCapability(updatedItem, current.model);
      }
      list[idx] = updatedItem;

      const nextDraft: ImageGenChannelValue = {
        ...prev,
        models: list,
      };

      // 主模型变更时，把该模型项的完整配置同步到渠道顶层兼容字段（旧版
      // 后端 / 旧版读取路径只认顶层字段，双写保证平滑兼容）。
      // 例外：把主模型项**禁用**时必须同时撤销它的默认身份 —— 顶层 model
      // 继续指向已关闭的项，UI 会显示「已禁用却仍是默认」，执行侧也可能
      // 报「未知模型」或继续跑到用户已经关掉的模型上。
      const revokingPrimary =
        field === "enabled" && value === false && wasPrimary;
      const nextPrimary = revokingPrimary
        ? (list.find(
            (item, index) =>
              index !== idx &&
              item.enabled !== false &&
              item.model.trim() !== "",
          ) ?? null)
        : null;
      // ComfyUI 的渠道能力是其他应用的回退值，不跟随单项编辑或主路由切换。
      if (prev.provider === "comfyui") {
        if (revokingPrimary) nextDraft.model = nextPrimary?.model ?? "";
        else if (wasPrimary) nextDraft.model = updatedItem.model;
        return nextDraft;
      }
      if (revokingPrimary) {
        nextDraft.model = nextPrimary?.model ?? "";
        nextDraft.defaultSize = nextPrimary?.defaultSize ?? "";
        nextDraft.defaultQuality = nextPrimary?.defaultQuality ?? "";
        nextDraft.supportedRatios = nextPrimary?.supportedRatios ?? "";
        nextDraft.supportedResolutions =
          nextPrimary?.supportedResolutions ?? "";
        nextDraft.supportedThinking = nextPrimary?.supportedThinking ?? "";
        nextDraft.supportedQualities = nextPrimary?.supportedQualities ?? "";
        nextDraft.customPrompt = nextPrimary?.customPrompt ?? "";
      } else if (wasPrimary) {
        nextDraft.model = updatedItem.model ?? "";
        nextDraft.defaultSize = updatedItem.defaultSize ?? "";
        nextDraft.defaultQuality = updatedItem.defaultQuality ?? "";
        nextDraft.supportedRatios = updatedItem.supportedRatios ?? "";
        nextDraft.supportedResolutions = updatedItem.supportedResolutions ?? "";
        nextDraft.supportedThinking = updatedItem.supportedThinking ?? "";
        nextDraft.supportedQualities = updatedItem.supportedQualities ?? "";
        nextDraft.customPrompt = updatedItem.customPrompt ?? "";
      }

      return nextDraft;
    });
  };

  const reviewKey = (item: ImageGenModelItem) =>
    profileKey(
      item,
      comfyItemWorkflow(item),
      comfyItemParamMap(item),
      comfyEndpointKey(draft?.baseUrl),
      draft ?? undefined,
    );
  // 高级文本已写进当前草稿，不能拿它为自己授权。老应用从原渠道读取已有声明。
  const reviewedItem = (item: ImageGenModelItem) =>
    reviewedProfiles.get(item.id)?.item ??
    channels
      .find((c) => c.id === draft?.id)
      ?.models?.find((m) => m.id === item.id);
  const profileProblem = (item: ImageGenModelItem) => {
    if (!validProfileShape(item.taskContract))
      return profileMessage("invalidJson");
    const profile = item.taskContract?.profile;
    const review = reviewedProfiles.get(item.id);
    const map = readParamMap(comfyItemParamMap(item));
    if (!map) return profileMessage("invalidJson");
    const before = reviewedItem(item);
    if (
      samplingConflict(map, item.agentControls) !== undefined ||
      samplingFields.some(
        (name) => grantsSampling(item, name) && !grantsSampling(before, name),
      )
    )
      return profileMessage("samplingError");
    if (!profile && !review) return "";
    const hash = observedHashes.get(comfyItemWorkflow(item));
    if (hash && hash !== profile?.workflowHash)
      return profileMessage("version");
    return review?.key === reviewKey(item) ? "" : profileMessage("changed");
  };
  const applyProfile = (
    next: ImageGenModelItem,
    copy: boolean,
    graph: ProfileGraph,
  ) => {
    if (!draft || draft.provider !== "comfyui" || comfyBindingRef.current)
      return;
    const source = currentModelList.findIndex(
      (m) => m.id === activeModelItem.id,
    );
    const creating = newApp?.item.id === next.id;
    if (!creating && (source < 0 || (!copy && next.id !== activeModelItem.id)))
      return;
    let index = source;
    if (copy || creating) {
      const inserted = insertApp(draft, next);
      if (!inserted) {
        setError(profileMessage("duplicate"));
        return;
      }
      index = inserted.index;
      setDraft(inserted.channel);
    } else {
      const models = currentModelList.slice();
      models[index] = next;
      setDraft({
        ...draft,
        models,
        ...(resolvePrimaryIndex(models, draft.model) === index
          ? { paramsSchema: next.paramsSchema }
          : {}),
      });
    }
    setLaunch(null);
    setReviewedProfiles((prev) =>
      new Map(prev).set(next.id, {
        item: next,
        key: reviewKey(next),
        execution: profileExecutionKey(next, draft),
      }),
    );
    setObservedHashes((prev) =>
      new Map(prev).set(comfyItemWorkflow(next), graph.workflowHash),
    );
    // 仅丢弃本项已合入的合法文本，不能覆盖其他页签的 JSON 中间态。
    const key = advancedJsonKey(next, index);
    setAdvancedJsonDrafts((prev) => ({ ...prev, [key]: {} }));
    setAdvancedJsonErrors((prev) => ({ ...prev, [key]: {} }));
    setActiveModelIndex(index);
    if (copy) setComfyManageOpen(true);
    setError("");
    setComfyMessage("");
    comfyReadinessSeqRef.current++;
    setComfyReadiness(parseComfyReadiness(graph.readiness));
    setComfyReadinessFor(reviewKey(next));
  };

  /** 更新当前选中的模型配置（`updateModelItemAt` 的当前 tab 入口）。 */
  const updateActiveModelItem = (
    field: keyof ImageGenModelItem,
    value: unknown,
  ) => {
    updateModelItemAt(safeModelIndex, field, value);
  };

  /**
   * 更新 ComfyUI 模型项的高级 JSON 文本。
   *
   * 合法时立即把结构化 object 写回草稿；非法文本保留在 textarea 里并记录
   * 字段错误，统一由保存前校验拦截（避免输入中间态被强行回滚）。
   */
  const updateAdvancedJson = (field: AdvancedJsonField, text: string) => {
    const key = activeJsonKey;
    setAdvancedJsonDrafts((prev) => ({
      ...prev,
      [key]: { ...prev[key], [field]: text },
    }));
    const parsed =
      field === "agentControls"
        ? parseAgentControlsJson(text)
        : parseTaskContractJson(text);
    setAdvancedJsonErrors((prev) => ({
      ...prev,
      [key]: { ...prev[key], [field]: parsed.ok ? "" : parsed.error },
    }));
    if (parsed.ok) {
      updateActiveModelItem(field, parsed.value);
    }
  };

  /**
   * 保存前校验所有会落盘的模型项高级 JSON。
   *
   * 优先校验 textarea 原始文本（合法文本已回写）；未改过的模型项则把
   * 结构化值重新序列化后校验。任一项失败都阻止保存，并切到首个出错的模型。
   */
  const validateAdvancedJson = (models: ImageGenModelItem[]): boolean => {
    const nextErrors: Record<string, AdvancedJsonFieldErrors> = {};
    let firstError = "";
    let firstErrorIndex = -1;
    models.forEach((item, index) => {
      // 空模型不会被写入存储，不必为它拦截保存。
      if (!item.model.trim()) {
        return;
      }
      const key = advancedJsonKey(item, index);
      const texts = advancedJsonDrafts[key];
      const fieldErrors: AdvancedJsonFieldErrors = {};
      // 用户改过的 textarea 文本优先；没改过的模型项也把结构化值重新
      // 序列化后过一遍校验（防止磁盘里已有的非法枚举被再次写回）。
      const agentControlsParsed = parseAgentControlsJson(
        texts?.agentControls ?? formatJsonObject(item.agentControls),
      );
      if (!agentControlsParsed.ok) {
        fieldErrors.agentControls = agentControlsParsed.error;
      }
      const taskContractParsed = parseTaskContractJson(
        texts?.taskContract ?? formatJsonObject(item.taskContract),
      );
      if (!taskContractParsed.ok) {
        fieldErrors.taskContract = taskContractParsed.error;
      }
      if (Object.keys(fieldErrors).length === 0) {
        return;
      }
      nextErrors[key] = fieldErrors;
      if (!firstError) {
        const label = item.name?.trim() || item.model.trim() || `#${index + 1}`;
        firstError = `${label}：${
          fieldErrors.agentControls ?? fieldErrors.taskContract ?? ""
        }`;
        firstErrorIndex = index;
      }
    });
    setAdvancedJsonErrors(nextErrors);
    if (!firstError) {
      return true;
    }
    setError(firstError);
    if (firstErrorIndex >= 0) {
      setActiveModelIndex(firstErrorIndex);
    }
    return false;
  };

  /**
   * 显式「按模型 ID 填充能力」：用内置能力库**无条件覆盖**当前模型的能力字段。
   *
   * 与改模型 ID 时的静默自动填充不同——用户点击按钮即视为明确要求套用能力库，
   * 因此不做 applyCapability 的「未定制」判定；命中能力库即覆盖 6 个能力字段
   * （并同步主模型的顶层兼容字段），未收录则提示、不改动任何字段。
   * 用单次 setDraft 完成，updater 内只做纯计算（StrictMode 下会被双调用）。
   */
  const fillCapabilityFromModel = () => {
    setError("");
    const capability = resolveModelCapability(activeModelItem.model);
    if (!capability) {
      setError(
        t("settings.imagegenCapabilityFillUnavailable", {
          defaultValue:
            "No built-in capability profile for model {model} — fill the fields manually.",
        }).replace("{model}", activeModelItem.model.trim() || "—"),
      );
      return;
    }
    // 能力库对「尺寸空间开放」的模型（gpt-image-2 / 2.5 系、Seedream、FLUX.2 等）
    // 故意留空 supported*：留空 = 未声明 = 后端不校验（放行任意合法尺寸），
    // 声明成白名单反而会误拦合法尺寸，因此提示语要说明「留空≠漏填」。
    const openSizeSpace =
      !capability.supportedRatios.trim() &&
      !capability.supportedResolutions.trim();
    setDraft((prev) => {
      if (!prev) return prev;
      const list =
        prev.models && prev.models.length > 0 ? [...prev.models] : [];
      const idx = Math.min(
        Math.max(0, activeModelIndex),
        Math.max(0, list.length - 1),
      );
      const current = list[idx];
      if (!current) return prev;
      const filled = forceApplyCapability(current);
      if (!filled) return prev;
      const wasPrimary = idx === resolvePrimaryIndex(list, prev.model);
      list[idx] = filled;
      const nextDraft: ImageGenChannelValue = { ...prev, models: list };
      // 与 updateActiveModelItem 一致：主模型变更时同步顶层兼容字段。
      if (wasPrimary) {
        nextDraft.model = filled.model ?? "";
        nextDraft.defaultSize = filled.defaultSize ?? "";
        nextDraft.defaultQuality = filled.defaultQuality ?? "";
        nextDraft.supportedRatios = filled.supportedRatios ?? "";
        nextDraft.supportedResolutions = filled.supportedResolutions ?? "";
        nextDraft.supportedThinking = filled.supportedThinking ?? "";
        nextDraft.supportedQualities = filled.supportedQualities ?? "";
      }
      return nextDraft;
    });
    // 结果提示：说明哪些字段因「尺寸空间开放」而故意留空（留空 = 后端不校验 = 放行）。
    setStatus(
      openSizeSpace
        ? t("settings.imagegenFillCapabilityOpenSpace", {
            defaultValue:
              "Filled from the built-in profile. This model has an open size space, so aspect ratios / resolutions stay empty (= no restriction, any valid size passes).",
          })
        : t("settings.imagegenFillCapabilityDone", {
            defaultValue: "Filled from the built-in profile for this model.",
          }),
    );
  };

  /** 将指定索引的模型设为默认主模型（一个渠道只有一个，切换即替换）。 */
  const setAsPrimaryModel = (index: number) => {
    setDraft((prev) => {
      if (!prev || !prev.models || !prev.models[index]) return prev;
      const target = prev.models[index];
      // 禁用项不能当默认主模型：否则执行侧必须回退到别的模型，UI 与执行
      // 就会不一致（用户以为自己选中了一个实际不会被调用的模型）。
      if (target.enabled === false) return prev;
      if (prev.provider === "comfyui")
        return {
          ...prev,
          model: target.model,
          paramsSchema: target.paramsSchema,
        };
      return {
        ...prev,
        model: target.model,
        defaultSize: target.defaultSize ?? prev.defaultSize,
        defaultQuality: target.defaultQuality ?? prev.defaultQuality,
        supportedRatios: target.supportedRatios ?? prev.supportedRatios,
        supportedResolutions:
          target.supportedResolutions ?? prev.supportedResolutions,
        supportedThinking: target.supportedThinking ?? prev.supportedThinking,
        supportedQualities:
          target.supportedQualities ?? prev.supportedQualities,
        customPrompt: target.customPrompt ?? prev.customPrompt,
      };
    });
  };

  /**
   * 提交模型 ID：同渠道内模型 ID 必须唯一。
   * 命中重复时拒绝写入（输入框会回退为原值）并提示，从源头杜绝
   * 「多个 tab 带同一默认主模型标记」。不切换 tab，避免打断输入。
   */
  const commitActiveModelId = (modelId: string) => {
    const target = modelId.trim();
    const duplicateIndex = currentModelList.findIndex(
      (item, idx) =>
        idx !== safeModelIndex &&
        target !== "" &&
        item.model.trim().toLowerCase() === target.toLowerCase(),
    );
    if (duplicateIndex >= 0) {
      setError(
        t("settings.imagegenModelDuplicateEdit", {
          defaultValue:
            "Model {model} already exists in this channel. Each model ID can only be configured once — edit the existing one instead.",
        }).replace("{model}", target),
      );
      return;
    }
    updateActiveModelItem("model", modelId);
  };

  /**
   * 查找已存在的同 ID 模型项索引（忽略大小写）。
   * 一个渠道内同一个模型 ID 只能配置一次——否则默认主模型标记无法唯一。
   */
  const findDuplicateModelIndex = (modelId: string): number => {
    const target = modelId.trim().toLowerCase();
    if (!target) return -1;
    return currentModelList.findIndex(
      (item) => item.model.trim().toLowerCase() === target,
    );
  };

  /** 从预设模板添加模型到当前渠道（同 ID 已存在时提示并跳到该 tab）。 */
  const addModelFromTemplate = (template: ImageGenTemplate) => {
    const duplicateIndex = findDuplicateModelIndex(template.model);
    if (duplicateIndex >= 0) {
      setActiveModelIndex(duplicateIndex);
      setError(
        t("settings.imagegenModelDuplicate", {
          defaultValue:
            "Model {model} is already configured in this channel — switched to it instead.",
        }).replace("{model}", template.model),
      );
      return;
    }
    setDraft((prev) => {
      if (!prev) return prev;
      const list = prev.models ? [...prev.models] : [];
      const newId = `model-${Date.now()}-${list.length + 1}`;
      const newItem: ImageGenModelItem = {
        id: newId,
        model: template.model,
        name: template.name.replace(/^[^ -]+ - /, ""),
        defaultSize: template.defaultSize ?? "",
        defaultQuality: template.defaultQuality ?? "",
        supportedRatios: template.supportedRatios ?? "",
        supportedResolutions: template.supportedResolutions ?? "",
        supportedThinking: template.supportedThinking ?? "",
        customPrompt: template.customPrompt ?? "",
        paramsSchema: template.paramsSchema ?? "",
        enabled: true,
      };
      list.push(newItem);
      return {
        ...prev,
        models: list,
      };
    });
    setActiveModelIndex(currentModelList.length);
  };

  /** 添加空白自定义模型（能力字段留空，选定模型 ID 后由能力库自动填充）。 */
  const addCustomModel = () => {
    setDraft((prev) => {
      if (!prev) return prev;
      const list = prev.models ? [...prev.models] : [];
      const newId = `model-${Date.now()}-${list.length + 1}`;
      const newItem: ImageGenModelItem = {
        id: newId,
        model: "",
        name: "",
        // 留空而非套用协议默认尺寸：避免「已有值」判定阻断后续能力库自动填充。
        defaultSize: "",
        defaultQuality: "",
        supportedRatios: "",
        supportedResolutions: "",
        supportedThinking: "",
        customPrompt: "",
        enabled: true,
      };
      list.push(newItem);
      return {
        ...prev,
        models: list,
      };
    });
    setActiveModelIndex(currentModelList.length);
  };

  /** 目录选择只建立临时对象，取消、转换失败和迟到结果都不会新建页签。 */
  const addComfyWorkflowModel = async (identifier: string) => {
    const picked = comfyModelChoiceById.get(identifier.trim().toLowerCase());
    if (!draft || !picked || comfyBindingRef.current || draftSaving) return;
    const route = picked.model.id;
    if (findDuplicateModelIndex(route) >= 0) {
      setError(profileMessage("duplicate"));
      return;
    }
    const map = readParamMap(draft.paramMap);
    if (!map) {
      setError(profileMessage("invalidJson"));
      return;
    }
    const generation = editorGeneration.current;
    const endpoint = comfyEndpointKey(draft.baseUrl);
    comfyBindingRef.current = true;
    setComfyBinding(true);
    setComfyMessage("");
    try {
      const resolved = await resolveComfyWorkflow(
        picked.workflowId,
        picked.source,
        "",
        "",
        picked.storeAsPath,
      );
      if (
        generation !== editorGeneration.current ||
        endpoint !== comfyEndpointRef.current
      )
        return;
      setNewApp({
        item: {
          id: crypto.randomUUID(),
          model: route,
          enabled: true,
          workflow: resolved.identifier,
        },
        map,
      });
    } catch (e) {
      if (generation === editorGeneration.current) setComfyMessage(String(e));
    } finally {
      if (generation === editorGeneration.current) {
        comfyBindingRef.current = false;
        setComfyBinding(false);
      }
    }
  };
  const removeModelItem = (index: number) => {
    if (!draftSaving && !comfyBindingRef.current && currentModelList.length > 1)
      setModelPendingDeletion(currentModelList[index]);
  };
  const confirmRemoveModelItem = (item: ImageGenModelItem) => {
    setModelPendingDeletion(null);
    if (!draft || comfyBindingRef.current || draftSaving) return;
    const result = removeApp(draft, item.id, safeModelIndex);
    if (!result) return;
    setDraft(result.channel);
    setActiveModelIndex(result.index);
    setLaunch(null);
    comfyReadinessSeqRef.current++;
    setComfyReadiness(null);
    setComfyReadinessFor("");
    setReviewedProfiles((prev) => {
      const next = new Map(prev);
      next.delete(item.id);
      return next;
    });
    const key = item.id.trim();
    setAdvancedJsonDrafts((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setAdvancedJsonErrors((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  /** 应用预设模板到草稿（会整体替换 models 列表）。 */
  const applyTemplate = (templateId: string) => {
    const tmpl = IMAGE_GEN_TEMPLATES.find((item) => item.id === templateId);
    if (!tmpl) return;
    const templateModelItem: ImageGenModelItem = {
      id: `model-${Date.now()}-1`,
      model: tmpl.model,
      name: tmpl.name.replace(/^[^ -]+ - /, ""),
      defaultSize: tmpl.defaultSize ?? "",
      defaultQuality: tmpl.defaultQuality ?? "",
      supportedRatios: tmpl.supportedRatios ?? "",
      supportedResolutions: tmpl.supportedResolutions ?? "",
      supportedThinking: tmpl.supportedThinking ?? "",
      customPrompt: tmpl.customPrompt ?? "",
      // 与 addModelFromTemplate 保持一致：套用模板也要带参数声明，
      // 否则一键填充后工具描述里永远看不到「能传什么」。
      paramsSchema: tmpl.paramsSchema ?? "",
      // 切换模板时清空上一个后端的绑定：ComfyUI 渠道不能继承 OpenAI 的
      // workflow / paramMap 残留（切回来会绑到不存在的工作流）。
      workflow: "",
      paramMap: "",
      enabled: true,
    };
    setDraft((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        name: prev.name.trim()
          ? prev.name
          : tmpl.name.replace(/^[^ -]+ - /, ""),
        provider: tmpl.provider,
        baseUrl: tmpl.baseUrl ?? prev.baseUrl,
        model: tmpl.model,
        defaultSize: tmpl.defaultSize ?? prev.defaultSize,
        defaultQuality: tmpl.defaultQuality ?? "",
        supportedRatios: tmpl.supportedRatios ?? "",
        supportedResolutions: tmpl.supportedResolutions ?? "",
        supportedThinking: tmpl.supportedThinking ?? "",
        customPrompt: tmpl.customPrompt ?? "",
        outputFormat: tmpl.outputFormat ?? "",
        webSearch: tmpl.webSearch ?? false,
        defaultStream: tmpl.defaultStream ?? prev.defaultStream,
        // 渠道级绑定同样清空，避免 ComfyUI 模板继承上一个渠道的工作流。
        workflow: "",
        paramMap: "",
        models: [templateModelItem],
      };
    });
    // 模板会整体替换 models 列表：旧模型项的高级 JSON 文本不再适用。
    resetProfileSession();
    setAdvancedJsonDrafts({});
    setAdvancedJsonErrors({});
    setActiveModelIndex(0);
  };

  /** 顶部模板选择：已有已配置模型时先二次确认，避免静默清空多模型配置。 */
  const requestApplyTemplate = (templateId: string) => {
    if (!templateId) return;
    const configuredCount = currentModelList.filter(
      (item) => item.model.trim() !== "",
    ).length;
    if (configuredCount > 1) {
      setTemplatePendingApply(templateId);
      return;
    }
    applyTemplate(templateId);
  };

  /**
   * 模型联动：切换模型后，若当前尺寸/质量不在该模型支持列表内，自动
   * 回退到该模型支持的第一个预设（尺寸）或 Auto（质量）。Gemini 覆盖
   * 512px/1K/2K/4K 档位（如 Pro 无 512px、Lite 仅 1K）；OpenAI 覆盖
   * dall-e/gpt-image 各自的标准尺寸与质量集。
   */
  useEffect(() => {
    setDraft((previous) => {
      if (!previous) {
        return previous;
      }
      if (previous.provider === "comfyui") return previous;
      if (previous.provider === "gemini") {
        const parsed = matchGeminiSizePreset(previous.defaultSize);
        const supportedSizes = getGeminiSizePresets(previous.model);
        return {
          ...previous,
          defaultSize: parsed.imageSize
            ? buildGeminiSize(parsed.ratio, supportedSizes[0] ?? "")
            : previous.defaultSize,
          defaultQuality: ["", "low", "medium", "high"].includes(
            previous.defaultQuality,
          )
            ? previous.defaultQuality
            : "",
        };
      }
      const caps = openaiStandardCaps(previous.model);
      const isArbitrary = supportsArbitraryOpenAISize(previous.model);
      const currentSize = previous.defaultSize.trim();
      return {
        ...previous,
        defaultSize: isArbitrary
          ? previous.defaultSize
          : caps.sizes.includes(currentSize)
            ? previous.defaultSize
            : (caps.sizes[0] ?? ""),
        defaultQuality:
          caps.quality.includes(previous.defaultQuality) ||
          previous.defaultQuality === ""
            ? previous.defaultQuality
            : "",
      };
    });
  }, [draft?.model, draft?.provider]);

  /** 保存弹窗草稿（添加或编辑）。 */
  const saveDraft = async () => {
    if (
      !draft ||
      invalidRequest ||
      comfyBindingRef.current ||
      newApp ||
      draftSaving
    ) {
      return;
    }
    setDraftSaving(true);
    setError("");
    setStatus("");

    // 非法高级 JSON 直接拦在写盘之前；错误会落到对应字段下方。
    if (!validateAdvancedJson(draft.models ?? [])) {
      setDraftSaving(false);
      return;
    }

    if (draft.provider === "comfyui") {
      const routes = new Set<string>();
      const ids = new Set<string>();
      for (const [index, item] of currentModelList.entries()) {
        const route = item.model.trim().toLowerCase();
        const problem =
          routes.has(route) || ids.has(item.id.trim())
            ? profileMessage("duplicate")
            : profileProblem(item);
        if (problem || (!route && item.taskContract?.profile)) {
          selectActiveModel(index);
          setError(
            item.model + " · " + (problem || profileMessage("invalidName")),
          );
          setDraftSaving(false);
          return;
        }
        routes.add(route);
        ids.add(item.id.trim());
      }
    }
    const cleanedModels: ImageGenModelItem[] = (draft.models ?? [])
      .map((m) => ({
        // agentControls / taskContract 由展开保留，写盘白名单在 utils 收口，
        // 这里不重建字段，避免又出现「form -> JSON 漏字段」的静默丢失。
        ...m,
        id: m.id || m.model.trim(),
        model: m.model.trim(),
        name: (m.name ?? "").trim(),
        defaultSize: (m.defaultSize ?? "").trim(),
        defaultQuality: (m.defaultQuality ?? "").trim(),
        supportedRatios: (m.supportedRatios ?? "").trim(),
        supportedResolutions: (m.supportedResolutions ?? "").trim(),
        supportedThinking: (m.supportedThinking ?? "").trim(),
        customPrompt: (m.customPrompt ?? "").trim(),
        enabled: m.enabled !== false,
      }))
      .filter((m) => m.model.length > 0)
      // 兜底去重：同一个模型 ID 只保留首个，保证默认主模型标记唯一
      // （面板已在添加/失焦两处拦截，这里防止历史脏数据再次写回存储）。
      .filter(
        (m, index, all) =>
          all.findIndex(
            (other) => other.model.toLowerCase() === m.model.toLowerCase(),
          ) === index,
      );

    // 默认主模型必须落在**启用**项上：顶层 model 指向禁用项时，后端
    // primary_model() 会改判，UI 也会显示「已禁用却仍是默认」。全部禁用时
    // 留空 —— 渠道即视为不可用（与后端 is_usable 判定一致）。
    const enabledModels = cleanedModels.filter((m) => m.enabled !== false);
    const draftPrimary = draft.model.trim();
    const draftPrimaryUsable =
      draftPrimary !== "" &&
      enabledModels.some(
        (m) => m.model.toLowerCase() === draftPrimary.toLowerCase(),
      );
    let primaryModel = draftPrimaryUsable ? draftPrimary : "";
    if (!primaryModel && enabledModels.length > 0) {
      primaryModel = enabledModels[0].model;
    }

    const primaryItem =
      enabledModels.find((m) => m.model === primaryModel) ??
      enabledModels[0] ??
      cleanedModels[0];

    const saved: ImageGenChannelValue = {
      ...draft,
      name: draft.name.trim(),
      baseUrl: draft.baseUrl.trim(),
      apiKey: draft.apiKey.trim(),
      proxyId: (draft.proxyId ?? "").trim(),
      model: primaryModel,
      ...(draft.provider === "comfyui"
        ? {}
        : {
            defaultSize:
              nonEmpty(primaryItem?.defaultSize) ?? draft.defaultSize.trim(),
            defaultQuality:
              nonEmpty(primaryItem?.defaultQuality) ??
              draft.defaultQuality.trim(),
            supportedRatios:
              nonEmpty(primaryItem?.supportedRatios) ??
              (draft.supportedRatios ?? "").trim(),
            supportedResolutions:
              nonEmpty(primaryItem?.supportedResolutions) ??
              (draft.supportedResolutions ?? "").trim(),
            supportedThinking:
              nonEmpty(primaryItem?.supportedThinking) ??
              (draft.supportedThinking ?? "").trim(),
            supportedQualities:
              nonEmpty(primaryItem?.supportedQualities) ??
              (draft.supportedQualities ?? "").trim(),
            customPrompt:
              nonEmpty(primaryItem?.customPrompt) ??
              (draft.customPrompt ?? "").trim(),
          }),
      outputFormat: draft.outputFormat.trim(),
      models: cleanedModels.length > 0 ? cleanedModels : undefined,
    };

    const next = isNewChannel
      ? [...channels, saved]
      : channels.map((item) => (item.id === saved.id ? saved : item));

    const ok = await persistChannels(
      next,
      isNewChannel
        ? t("settings.imagegenAddChannelSuccess", {
            defaultValue: "Channel {name} added.",
          }).replace("{name}", channelLabel(saved))
        : t("settings.imagegenEditChannelSuccess", {
            defaultValue: "Channel {name} updated.",
          }).replace("{name}", channelLabel(saved)),
    );
    setDraftSaving(false);
    if (ok) {
      setEditorOpen(false);
      invalidateComfy();
      setDraft(null);
    }
  };

  /** 请求删除渠道（弹出确认对话框）。 */
  const requestRemoveChannel = (channel: ImageGenChannelValue) => {
    setChannelPendingDeletion(channel);
  };

  /** 确认删除渠道（立即保存）。 */
  const confirmRemoveChannel = async () => {
    const channel = channelPendingDeletion;
    if (!channel) {
      return;
    }
    setChannelPendingDeletion(null);
    const label = channelLabel(channel);
    const next = channels.filter((item) => item.id !== channel.id);
    await persistChannels(
      next,
      t("settings.imagegenDeleteChannelSuccess", {
        defaultValue: "Channel {name} deleted.",
      }).replace("{name}", label),
    );
  };

  /** 复制渠道（生成 *-Copy-n 唯一名称与新 id，默认未启用）。 */
  const duplicateChannel = async (channel: ImageGenChannelValue) => {
    if (isSaving) {
      return;
    }
    // 命名规则：*-Copy-n（n 为递增数字，避免与既有渠道名冲突）。
    const sourceName =
      channel.name.trim() || defaultChannelName(channel.provider);
    const nextName = buildDuplicateName(
      sourceName,
      channels.map((item) => item.name),
    );
    const cloned: ImageGenChannelValue = {
      ...channel,
      ...(channel.provider === "comfyui" && channel.models?.length
        ? {
            models: channel.models.map(cloneAppSettings),
            paramsSchema: undefined,
          }
        : {}),
      id: generateChannelId(channel.provider, channels.length),
      name: nextName,
      // 复制后默认未启用，避免多个渠道同时启用造成混淆。
      enabled: false,
    };
    const next = [...channels, cloned];
    await persistChannels(
      next,
      t("settings.imagegenDuplicateChannelSuccess", {
        defaultValue: "Channel {name} duplicated.",
      }).replace("{name}", channelLabel(cloned)),
    );
  };

  /** 弹窗内草稿字段更新。 */
  const updateDraft = <K extends keyof ImageGenChannelValue>(
    field: K,
    value: ImageGenChannelValue[K],
  ) => {
    setDraft((previous) =>
      previous ? { ...previous, [field]: value } : previous,
    );
  };

  const updateDraftEvent =
    (field: keyof ImageGenChannelValue) =>
    (event: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
      const value =
        event.target instanceof HTMLInputElement &&
        event.target.type === "checkbox"
          ? event.target.checked
          : event.target.value;
      updateDraft(field, value as never);
    };

  /** 弹窗内加载模型列表。 */
  const requestDraftModels = async () => {
    // 完整端点不能用于推导模型列表地址。
    if (!draft || draftModelsLoading || !canFetchModels) return;
    setDraftModelsLoading(true);
    setDraftModelsError(null);
    const isGemini = draft.provider === "gemini";
    const isNovelai = draft.provider === "novelai";
    const defaultBaseUrl = isGemini
      ? DEFAULT_GEMINI_BASE_URL
      : isNovelai
        ? DEFAULT_NOVELAI_BASE_URL
        : DEFAULT_OPENAI_BASE_URL;
    // 自建的 OpenAI 兼容工作流端点，模型名就是工作流文件名，
    // 不叫 gpt-image / dall-e，按官方前缀筛会把整份列表清空 —— 这类渠道放行全部。
    const workflowChannel =
      /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(
        draft.baseUrl.trim(),
      );
    // 本地/自建的 OpenAI 兼容端点常常不提供 /v1/models：空列表会把原因藏起来，
    // 这里把「两种可能」直接讲清楚，而不是让用户对着空白猜。
    const localEndpointHint = workflowChannel
      ? t("settings.imagegenLocalEndpointNoModels", {
          defaultValue:
            "没有拉到模型列表：该端点可能不提供 /v1/models。若它是自建的 OpenAI 兼容工作流端点，请确认 Base URL 以 /v1 结尾；若你想连本机 ComfyUI，改用「ComfyUI（原生直连）」渠道 —— 那条路不需要模型列表。",
        })
      : null;

    try {
      const allModels = await window.snow.fetchAvailableModelsForConfig({
        baseUrl: draft.baseUrl.trim() || defaultBaseUrl,
        baseUrlMode: "custom",
        apiKey: draft.apiKey.trim(),
        requestMethod: isGemini ? "gemini" : "openai",
        customHeaderSchemeId:
          draft.requestOptions?.customHeaderSchemeId?.trim() || "__DISABLED__",
        requestOptions: draft.requestOptions ?? {},
      });
      const picked = filterImageModels(allModels, draft.provider, {
        allowAll: workflowChannel,
      });
      setDraftModels(picked);
      if (workflowChannel && picked.length === 0) {
        setDraftModelsError(localEndpointHint);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setDraftModelsError(
        localEndpointHint ? `${localEndpointHint}\n${message}` : message,
      );
    } finally {
      setDraftModelsLoading(false);
    }
  };

  const filteredChannels = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) {
      return channels;
    }
    return channels.filter((channel) => {
      const haystack = [
        channel.name,
        channel.baseUrl,
        channel.model,
        channel.provider,
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(query);
    });
  }, [channels, searchQuery]);

  const enabledCount = channels.filter((channel) => channel.enabled).length;
  const transfer = useModelConfigTransfer({
    kind: "imagegen",
    onImported: load,
    setStatus,
    setError,
  });
  const isBusy = isLoading || isSaving || transfer.isTransferring;

  const selectedChannelIdSet = useMemo(
    () => new Set(selectedChannelIds),
    [selectedChannelIds],
  );
  const selectedChannelCount = selectedChannelIds.length;
  const isAllFilteredSelected =
    filteredChannels.length > 0 &&
    filteredChannels.every((channel) => selectedChannelIdSet.has(channel.id));
  const isPartiallySelected =
    !isAllFilteredSelected &&
    filteredChannels.some((channel) => selectedChannelIdSet.has(channel.id));

  // 列表变化（删除、导入、保存）后丢弃已不存在的选中项。
  useEffect(() => {
    setSelectedChannelIds((previous) => {
      const available = new Set(channels.map((channel) => channel.id));
      const next = previous.filter((id) => available.has(id));
      return next.length === previous.length ? previous : next;
    });
  }, [channels]);

  const toggleChannelSelection = (channelId: string) => {
    setSelectedChannelIds((previous) =>
      previous.includes(channelId)
        ? previous.filter((id) => id !== channelId)
        : [...previous, channelId],
    );
  };

  const toggleSelectAll = () => {
    const filteredIds = filteredChannels.map((channel) => channel.id);
    setSelectedChannelIds((previous) => {
      const everySelected =
        filteredIds.length > 0 &&
        filteredIds.every((id) => previous.includes(id));
      return everySelected
        ? previous.filter((id) => !filteredIds.includes(id))
        : Array.from(new Set([...previous, ...filteredIds]));
    });
  };

  /** 按渠道 id 顺序重排并立即保存（顺序即设置文件中的渠道顺序）。 */
  const reorderChannels = async (orderedIds: string[]): Promise<void> => {
    const remaining = new Map(channels.map((channel) => [channel.id, channel]));
    const next: ImageGenChannelValue[] = [];
    for (const id of orderedIds) {
      const channel = remaining.get(id);
      if (channel) {
        next.push(channel);
        remaining.delete(id);
      }
    }
    for (const channel of channels) {
      if (remaining.has(channel.id)) {
        next.push(channel);
      }
    }
    await persistChannels(next);
  };

  const reorder = useApiConfigReorder({
    allNames: channels.map((channel) => channel.id),
    visibleNames: filteredChannels.map((channel) => channel.id),
    onReorder: (orderedIds) => void reorderChannels(orderedIds),
  });

  /** 批量删除已选渠道（一次确认、一次保存）。 */
  const confirmRemoveSelected = async (): Promise<void> => {
    setBulkDeletePending(false);
    const next = channels.filter(
      (channel) => !selectedChannelIdSet.has(channel.id),
    );
    const count = channels.length - next.length;
    await persistChannels(
      next,
      t("settings.imagegenDeleteSelectedSuccess", {
        defaultValue: "Deleted {count} channels.",
      }).replace("{count}", String(count)),
    );
    setSelectedChannelIds([]);
  };

  /** ComfyUI 预检卡片：服务连接与图片可用性分开，失败项可展开。 */
  /**
   * 渠道级生效的工作流标识：渠道 workflow > 渠道主模型。
   *
   * 预检与卡片必须用同一个标识，否则会拿 A 去查、却等 B 的结果，
   * 文件查不到时异常被吞掉，只剩「尚未检查」。
   */
  const comfyChannelWorkflow = (): string =>
    (draft?.workflow ?? "").trim() || (draft?.model ?? "").trim();

  /** 模型项级生效的工作流标识：item.workflow > 渠道 workflow > item.model。
   *
   * 与执行侧同规则；**不能**再回退渠道主模型，否则卡片与预检可能指向
   * 两个不同的工作流文件。
   */
  const comfyItemWorkflow = (item?: ImageGenModelItem): string =>
    (item?.workflow ?? "").trim() ||
    (draft?.workflow ?? "").trim() ||
    (item?.model ?? "").trim();

  /** 模型项级生效的 paramMap：item.paramMap > 渠道 paramMap（执行侧同序）。 */
  const comfyItemParamMap = (item?: ImageGenModelItem): string =>
    (item?.paramMap ?? "").trim() || (draft?.paramMap ?? "").trim();

  const renderComfyReadiness = (
    workflow: string,
    owner = workflow.trim(),
  ): React.JSX.Element | null => {
    if (draft?.provider !== "comfyui") {
      return null;
    }
    const identifier = workflow.trim();
    if (!identifier) {
      return (
        <div className="imagegen-comfy-readiness">
          <span className="imagegen-comfy-readiness-title">
            {t("settings.imagegenComfyReadiness", { defaultValue: "检查结果" })}
          </span>
          <small className="api-settings-field-hint">
            {t("settings.imagegenComfyPickFirst", {
              defaultValue: "选择工作流后显示检查结果",
            })}
          </small>
        </div>
      );
    }
    const readiness = comfyReadinessFor === owner ? comfyReadiness : null;
    if (!readiness) {
      return (
        <div className="imagegen-comfy-readiness">
          <span className="imagegen-comfy-readiness-title">
            {t("settings.imagegenComfyReadiness", { defaultValue: "检查结果" })}
          </span>
          <small className="api-settings-field-hint">
            {t("settings.imagegenComfyCheckPending", {
              defaultValue:
                "尚未检查；刷新或重新选择工作流后会读取节点与模型清单",
            })}
          </small>
        </div>
      );
    }
    return (
      <div className="imagegen-comfy-readiness">
        <span className="imagegen-comfy-readiness-title">
          {t("settings.imagegenComfyReadiness", { defaultValue: "检查结果" })}
        </span>
        <div className="imagegen-comfy-readiness-row">
          <span className={readiness.serviceConnected ? "ok" : "warn"}>
            {readiness.serviceConnected
              ? t("settings.imagegenComfyServiceConnected", {
                  defaultValue: "ComfyUI 已连接",
                })
              : t("settings.imagegenComfyServiceUnverified", {
                  defaultValue: "未能确认服务连接",
                })}
          </span>
          <span
            className={
              readiness.status === "ready"
                ? "ok"
                : readiness.status === "offline"
                  ? "warn"
                  : "bad"
            }
          >
            {readiness.status === "ready"
              ? t("settings.imagegenComfyReady", { defaultValue: "预检通过" })
              : readiness.status === "offline"
                ? t("settings.imagegenComfyOffline", {
                    defaultValue: "仅完成离线分析",
                  })
                : t("settings.imagegenComfyNotReady", {
                    defaultValue: "有阻断项",
                  })}
          </span>
        </div>
        {readiness.issues.length > 0 ? (
          <ul className="imagegen-comfy-readiness-issues">
            {readiness.issues.map((issue) => (
              <li key={issue.code} className={issue.severity}>
                <span>{issue.message}</span>
                {issue.items?.length ? (
                  <details>
                    <summary>
                      {t("settings.imagegenComfyIssueDetails", {
                        defaultValue: "查看缺失项",
                      })}
                    </summary>
                    <ul>
                      {issue.items.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </details>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        <small className="api-settings-field-hint">
          {t("settings.imagegenComfyReadinessHint", {
            defaultValue:
              "检查结果只说明图与当前服务是否可用，不会修改工作流；参数映射与 Agent 权限在「专家设置」里调整。",
          })}
        </small>
      </div>
    );
  };

  const renderDraftPanel = (): React.JSX.Element => {
    if (!draft) {
      return <></>;
    }
    const isGemini = draft.provider === "gemini";
    const isNovelai = draft.provider === "novelai";
    const defaultBaseUrl = isGemini
      ? DEFAULT_GEMINI_BASE_URL
      : isNovelai
        ? DEFAULT_NOVELAI_BASE_URL
        : DEFAULT_OPENAI_BASE_URL;
    const modelPlaceholder = isGemini
      ? GEMINI_MODEL_EXAMPLES
      : isNovelai
        ? NOVELAI_MODEL_EXAMPLES
        : OPENAI_MODEL_EXAMPLES;
    const currentModelId = activeModelItem.model;
    // 尺寸/思考等参数控件沿用原判定：渠道协议为 Gemini，或模型 ID 属于
    // Gemini 生图家族（兼容「OpenAI 兼容中转跑 Gemini 模型」的场景）。
    const isGeminiModel = isGemini || isGeminiFamilyModel(currentModelId);
    const activeCaps = getModelCapabilities(currentModelId);
    const capability = resolveModelCapability(currentModelId);
    // 联网搜索仅 Gemini **原生协议**（google_search grounding）支持：必须
    // 渠道协议为 Gemini，且当前模型属于 Gemini 生图家族，且能力库确认支持。
    const supportsWebSearch =
      isGemini &&
      isGeminiFamilyModel(currentModelId) &&
      capability?.webSearch !== false;
    // 默认主模型唯一：索引与「主模型解析」结果一致才算主模型，多 tab 同 ID
    // 时只有唯一一个 tab 会被标记。禁用项永远不是默认主模型。
    const isPrimaryActive =
      activeModelItem.enabled !== false &&
      safeModelIndex === resolvePrimaryIndex(currentModelList, draft.model);

    const isComfyui = draft.provider === "comfyui";
    // 已挂到本渠道的工作流（模型 ID 形态）：添加菜单把它们置灰，
    // 免得用户点了才发现「已存在」。
    const configuredComfyIds = new Set(
      currentModelList
        .map((item) => item.model.trim().toLowerCase())
        .filter((id) => id && id !== COMFY_PLACEHOLDER_MODEL_ID),
    );
    /**
     * ComfyUI 的添加入口：**只列当前渠道真实可用的工作流**。
     *
     * 渠道模板（`comfyui-local`）与「空白工作流」都属于渠道层/表单层的事，
     * 出现在工作流菜单里只会让用户多点一次、并选中一个并不存在的工作流。
     * 列表为空时给出原因与刷新入口，而不是先造一个空白项让用户自己猜。
     */
    const comfyAddWorkflowOptions: CustomSelectOption[] = isComfyui
      ? [
          {
            value: "",
            label: "+ " + profileMessage("attach"),
          },
          ...(comfyBusy
            ? [
                {
                  value: "__loading__",
                  label: t("settings.imagegenComfyPulling", {
                    defaultValue: "读取中…",
                  }),
                  disabled: true,
                },
              ]
            : comfyModelChoices.length === 0
              ? [
                  {
                    value: "__empty__",
                    label:
                      comfyMessage ||
                      t("settings.imagegenComfyEmpty", {
                        defaultValue:
                          "ComfyUI 没有画布工作流，工作流库也是空的。",
                      }),
                    disabled: true,
                  },
                ]
              : comfyModelChoices.map((choice) => {
                  const configured = configuredComfyIds.has(
                    choice.id.toLowerCase(),
                  );
                  return {
                    value: choice.id,
                    label: configured
                      ? `${choice.id} · ${t(
                          "settings.imagegenComfyWorkflowConfigured",
                          { defaultValue: "已添加" },
                        )}`
                      : choice.id,
                    disabled: configured,
                  };
                })),
          {
            value: "__refresh__",
            label: t("settings.imagegenComfyPull", {
              defaultValue: "刷新列表",
            }),
            disabled: comfyBusy,
          },
        ]
      : [];
    /** 非 ComfyUI 渠道沿用原来的「添加模型」菜单（模板属于这一层）。 */
    const modelAddOptions: CustomSelectOption[] = isComfyui
      ? []
      : [
          {
            value: "",
            label: `+ ${t("settings.imagegenAddModel", {
              defaultValue: "Add model",
            })}`,
          },
          {
            value: "__custom__",
            label: t("settings.imagegenAddCustomModel", {
              defaultValue: "Add custom blank model",
            }),
          },
          ...IMAGE_GEN_TEMPLATES.filter(
            (tmpl) => tmpl.provider === draft.provider,
          ).map((tmpl) => ({
            value: tmpl.id,
            label: tmpl.name,
          })),
        ];

    return (
      <div className="api-settings-form-body">
        {isComfyui && comfyManageOpen && (
          <section className="workflow-profile-bar">
            <div className="workflow-profile-line">
              <strong>{profileMessage("workflows")}</strong>
              <CustomSelect
                value=""
                filterable
                filterPlaceholder={profileMessage("attach")}
                options={comfyAddWorkflowOptions}
                onChange={(val) => {
                  if (val === "__refresh__") void refreshComfyWorkflows(true);
                  else if (val) void addComfyWorkflowModel(val);
                }}
                onOpenChange={(open) => {
                  if (open) void refreshComfyWorkflows();
                }}
                disabled={draftSaving || comfyBinding}
                portal
                dropdownMinWidth={320}
              />
            </div>
            {comfyMessage && <small role="status">{comfyMessage}</small>}
            <ComfyAppList
              channel={draft}
              active={safeModelIndex}
              disabled={draftSaving || comfyBinding}
              onRemove={removeModelItem}
              onSelect={(index, action) => {
                selectActiveModel(index);
                if (action !== "select")
                  setLaunch({
                    id: currentModelList[index].id,
                    action,
                    token: crypto.randomUUID(),
                  });
              }}
            />
          </section>
        )}
        {isComfyui && newApp && (
          <ProfileModal
            target={newApp.item}
            copy={false}
            workflow={newApp.item.workflow!}
            endpoint={comfyEndpointKey(draft.baseUrl)}
            paramMap={draft.paramMap?.trim() || ""}
            map={newApp.map}
            close={() => setNewApp(null)}
            onApply={applyProfile}
          />
        )}
        <div className="api-settings-form-section">
          <strong className="api-settings-form-section-title">
            {t("settings.formBasic", { defaultValue: "Basic" })}
          </strong>
          <div className="api-settings-form-grid">
            <label className="api-settings-field imagegen-field-wide">
              <span className="api-settings-field-label">
                <Sparkles
                  size={13}
                  style={{
                    display: "inline-block",
                    marginRight: 4,
                    verticalAlign: -1,
                  }}
                />
                {t("settings.imagegenTemplate", {
                  defaultValue: "Preset template",
                })}
              </span>
              <CustomSelect
                value=""
                options={[
                  {
                    value: "",
                    label: t("settings.imagegenTemplateSelect", {
                      defaultValue:
                        "Select a template to auto-fill settings...",
                    }),
                  },
                  ...IMAGE_GEN_TEMPLATES.map((tmpl) => ({
                    value: tmpl.id,
                    label: tmpl.name,
                    description: tmpl.description,
                  })),
                ]}
                onChange={(templateId) => requestApplyTemplate(templateId)}
                disabled={draftSaving}
                portal
              />
            </label>

            <label className="api-settings-field imagegen-field-wide">
              <ApiSettingsFieldLabel
                hint={t("settings.imagegenChannelNameHint", {
                  defaultValue:
                    "Custom name shown in the list and used by the agent (leave empty to use the default).",
                })}
              >
                {t("settings.imagegenChannelName", {
                  defaultValue: "Channel name",
                })}
              </ApiSettingsFieldLabel>
              <input
                type="text"
                value={draft.name}
                onChange={updateDraftEvent("name")}
                placeholder={defaultChannelName(draft.provider)}
                disabled={draftSaving}
                spellCheck={false}
                autoFocus
              />
            </label>

            <label className="api-settings-field">
              <span className="api-settings-field-label">
                {t("settings.imagegenProvider", { defaultValue: "Provider" })}
              </span>
              <CustomSelect
                value={draft.provider}
                options={[
                  {
                    value: "openai",
                    label: t("settings.imagegenProviderOpenai", {
                      defaultValue: "OpenAI",
                    }),
                  },
                  {
                    value: "gemini",
                    label: t("settings.imagegenProviderGemini", {
                      defaultValue: "Google Gemini",
                    }),
                  },
                  {
                    value: "novelai",
                    label: t("settings.imagegenProviderNovelai", {
                      defaultValue: "NovelAI",
                    }),
                  },
                  {
                    value: "comfyui",
                    label: t("settings.imagegenProviderComfyui", {
                      defaultValue: "ComfyUI (local)",
                    }),
                  },
                ]}
                onChange={(provider) => {
                  invalidateComfy();
                  updateDraft("provider", provider as ImageGenProvider);
                  setComfyReadiness(null);
                  setComfyReadinessFor("");
                  // 切换服务商时清空对目标不适用且已条件隐藏的字段，
                  // 避免残留值在隐藏状态下继续生效而用户无法管理：
                  // Gemini / NovelAI 不使用 defaultQuality/outputFormat；
                  // OpenAI 不使用 webSearch。
                  // 注意：ComfyUI 的隐藏字段**不清空**——隐藏不等于删除，
                  // 用户切回云端服务商时旧配置仍然保留。
                  if (provider === "gemini" || provider === "novelai") {
                    updateDraft("defaultQuality", "");
                    updateDraft("outputFormat", "");
                  } else {
                    updateDraft("webSearch", false);
                  }
                }}
                disabled={draftSaving}
                portal
              />
            </label>

            <label className="api-settings-field">
              <span className="api-settings-field-label">
                {t("settings.imagegenEnabled", { defaultValue: "Enabled" })}
              </span>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  checked={draft.enabled}
                  onChange={updateDraftEvent("enabled")}
                  disabled={draftSaving}
                />
                <span className="toggle-slider" />
              </label>
            </label>
          </div>
        </div>

        <div className="api-settings-form-section">
          <strong className="api-settings-form-section-title">
            {t("settings.imagegenConnection", {
              defaultValue: "Provider connection",
            })}
          </strong>
          <div className="api-settings-form-grid">
            <label className="api-settings-field wide">
              <ApiSettingsFieldLabel
                hint={t("settings.proxyForServiceInfo", {
                  defaultValue:
                    "该配置的请求走指定代理；默认跟随系统启用的代理，系统未启用时直连。",
                })}
              >
                {t("settings.proxyForService", { defaultValue: "网络代理" })}
              </ApiSettingsFieldLabel>
              <ProxySettingSelect
                value={draft.proxyId}
                onChange={(value) => updateDraft("proxyId", value)}
                disabled={draftSaving}
              />
            </label>
            <label className="api-settings-field">
              <ApiSettingsFieldLabel
                hint={t("settings.imagegenBaseUrlHint", {
                  defaultValue: "Leave empty to use the provider default",
                })}
              >
                {t("settings.imagegenBaseUrl", {
                  defaultValue: "Base URL",
                })}
              </ApiSettingsFieldLabel>
              <input
                type="text"
                value={draft.baseUrl}
                onChange={updateDraftEvent("baseUrl")}
                placeholder={defaultBaseUrl}
                disabled={draftSaving}
                spellCheck={false}
              />
              {/* 服务状态贴着地址框：同宽、同一行，只给小圆点上色；
                  离线时在同一位置换成「无法连接 / 重试」，原因放下面。 */}
              {draft.provider === "comfyui" ? (
                <div className="imagegen-comfy-service-wrap">
                  <div className="imagegen-comfy-service-row">
                    <span
                      className={`imagegen-comfy-service ${comfyService.status}`}
                    >
                      <span
                        className="imagegen-comfy-service-dot"
                        aria-hidden="true"
                      />
                      <span className="imagegen-comfy-service-label">
                        {comfyService.status === "checking"
                          ? t("settings.imagegenComfyServiceChecking", {
                              defaultValue: "检查中…",
                            })
                          : comfyService.status === "connected"
                            ? `${t("settings.imagegenComfyServiceConnected", {
                                defaultValue: "已连接",
                              })}${
                                comfyService.version
                                  ? ` · v${comfyService.version}`
                                  : ""
                              }`
                            : comfyService.status === "unreachable"
                              ? t("settings.imagegenComfyServiceUnreachable", {
                                  defaultValue: "无法连接",
                                })
                              : t("settings.imagegenComfyServiceIdle", {
                                  defaultValue: "尚未检测",
                                })}
                      </span>
                    </span>
                    <button
                      type="button"
                      className="imagegen-comfy-service-retry"
                      onClick={() => void recheckComfyService(draft.baseUrl)}
                      disabled={
                        draftSaving ||
                        comfyService.status === "checking" ||
                        comfyBusy
                      }
                    >
                      {comfyService.status === "unreachable"
                        ? t("settings.imagegenComfyServiceRetry", {
                            defaultValue: "重试",
                          })
                        : t("settings.imagegenComfyServiceRecheck", {
                            defaultValue: "重新检测",
                          })}
                    </button>
                  </div>
                  <small className="api-settings-field-hint imagegen-comfy-service-hint">
                    {comfyService.status === "unreachable"
                      ? comfyService.message ||
                        t("settings.imagegenComfyServiceHint", {
                          defaultValue:
                            "无法连接 ComfyUI；本地副本仍可查看，但暂不能出图。",
                        })
                      : "\u00A0"}
                  </small>
                </div>
              ) : null}
            </label>

            {/* 本地 ComfyUI：单工作流渠道的默认工作流（多模型渠道请用模型页签里的配置） */}
            {draft.provider === "comfyui" &&
            (draft.models ?? []).length === 0 ? (
              <div
                className="api-settings-field"
                style={{ gridColumn: "1 / -1" }}
              >
                <ApiModelCombobox
                  label={t("settings.imagegenComfyWorkflow", {
                    defaultValue: "ComfyUI 工作流",
                  })}
                  labelAction={
                    <button
                      type="button"
                      className="api-settings-form-btn secondary"
                      style={{
                        fontSize: 11,
                        padding: "1px 7px",
                        height: "auto",
                        display: "inline-flex",
                        alignItems: "center",
                      }}
                      onClick={(event) => {
                        event.preventDefault();
                        void refreshComfyWorkflows(true);
                      }}
                      disabled={draftSaving || comfyBusy || comfyBinding}
                      title={t("settings.imagegenComfyPullHint", {
                        defaultValue:
                          "重新读取 ComfyUI 的工作流目录（/userdata/workflows）与本地工作流库",
                      })}
                    >
                      <RefreshCw size={11} style={{ marginRight: 4 }} />
                      {comfyBusy
                        ? t("settings.imagegenComfyPulling", {
                            defaultValue: "读取中…",
                          })
                        : t("settings.imagegenComfyPull", {
                            defaultValue: "刷新列表",
                          })}
                    </button>
                  }
                  value={draft.workflow ?? ""}
                  placeholder={t("settings.imagegenComfyPick", {
                    defaultValue: "选择工作流…",
                  })}
                  disabled={draftSaving}
                  models={comfyWorkflowChoices}
                  knownModels={comfyWorkflowSourceHints}
                  groups={comfyWorkflowGroups}
                  groupOrder={comfyModelGroupOrder}
                  labelById={comfyWorkflowLabelById}
                  isLoading={comfyBusy}
                  error={null}
                  hasLoaded={!comfyBusy}
                  loadingText={t("settings.imagegenComfyPulling", {
                    defaultValue: "读取中…",
                  })}
                  noModelsText={t("settings.imagegenComfyEmpty", {
                    defaultValue: "ComfyUI 没有画布工作流，工作流库也是空的。",
                  })}
                  retryText={t("settings.imagegenComfyPull", {
                    defaultValue: "刷新列表",
                  })}
                  onChange={pickComfyChannelWorkflow}
                  onRequestModels={() => void refreshComfyWorkflows()}
                  onRetry={() => void refreshComfyWorkflows(true)}
                />
                <small className="api-settings-field-hint">
                  {comfyMessage ||
                    comfyResolvedPath(draft.workflow) ||
                    t("settings.imagegenComfyHint", {
                      defaultValue:
                        "工作流名直接来自 ComfyUI 自己的目录（/userdata/workflows），选中后自动转成 API 格式 —— 不需要装任何桥接插件。",
                    })}
                </small>
                {renderComfyReadiness(comfyChannelWorkflow())}
                <details>
                  <textarea
                    value={draft.workflow ?? ""}
                    onChange={(event) =>
                      updateDraft("workflow", event.target.value)
                    }
                    rows={2}
                    spellCheck={false}
                    placeholder='anima-t2i.api.json · 或 ComfyUI 工作流名 · 或内联 {"3":{"class_type":…}}'
                    disabled={draftSaving}
                  />
                  <small className="api-settings-field-hint">
                    {comfyResolvedPath(draft.workflow)
                      ? `解析为：${comfyResolvedPath(draft.workflow)}`
                      : "只填逻辑名（库文件名或 ComfyUI 工作流名），真实路径由后端解析 —— 换机器不用改配置。"}
                  </small>
                  <input
                    type="text"
                    value={draft.paramMap ?? ""}
                    onChange={(event) =>
                      updateDraft("paramMap", event.target.value)
                    }
                    placeholder='留空 = 自动推导（例：{"prompt":"11.text"}）'
                    disabled={draftSaving}
                    spellCheck={false}
                  />
                </details>
              </div>
            ) : null}

            {draft.provider !== "comfyui" ? (
              <label className="api-settings-field span-2">
                <span className="api-settings-field-label">
                  {t("settings.imagegenApiKey", { defaultValue: "API key" })}
                </span>
                <div className="api-settings-password-wrap">
                  <input
                    type={showApiKey ? "text" : "password"}
                    value={draft.apiKey}
                    onChange={updateDraftEvent("apiKey")}
                    placeholder="sk-..."
                    disabled={draftSaving}
                    spellCheck={false}
                    autoComplete="off"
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
            ) : null}
          </div>
        </div>

        {!isComfyui && (
          <AuxiliaryRequestFields
            value={draft.requestOptions}
            onChange={(value) => updateDraft("requestOptions", value)}
            onValidityChange={setRequestValid}
          />
        )}

        {/* 多模型配置区块（支持单渠道配置多个绘图模型及各自独立参数） */}
        <div className="api-settings-form-section">
          <strong className="api-settings-form-section-title">
            {draft.provider === "comfyui"
              ? t("settings.imagegenComfyWorkflowsGroup", {
                  defaultValue: "工作流",
                })
              : t("settings.imagegenMultiModelsGroup", {
                  defaultValue: "Image models (multi-model channel)",
                })}
            <ApiSettingsHintIcon
              hint={
                draft.provider === "comfyui"
                  ? t("settings.imagegenComfyWorkflowsHint", {
                      defaultValue:
                        "一个渠道可以挂多个工作流；每个工作流有自己的参数、检查结果与默认身份。",
                    })
                  : t("settings.imagegenMultiModelsHint", {
                      defaultValue:
                        "A channel connection can include multiple image models. Each model independently configures size, quality, thinking effort, and custom prompt.",
                    })
              }
            />
          </strong>

          <div className="imagegen-models-manager">
            {!isComfyui ? (
              <div className="imagegen-models-tabs-bar">
                <div className="imagegen-models-tabs-list" role="tablist">
                  {currentModelList.map((item, idx) => {
                    const isTabActive = idx === safeModelIndex;
                    // 默认主模型标记唯一：与 resolvePrimaryIndex 结果一致、
                    // 且该项处于启用状态才标记（禁用项不能被显示成默认）。
                    const isPrimary =
                      item.enabled !== false &&
                      idx ===
                        resolvePrimaryIndex(currentModelList, draft.model);
                    const tabLabel =
                      item.name?.trim() ||
                      item.model?.trim() ||
                      (draft.provider === "comfyui"
                        ? `${t("settings.imagegenComfyWorkflowFallback", {
                            defaultValue: "工作流",
                          })} #${idx + 1}`
                        : `模型 #${idx + 1}`);
                    return (
                      <div
                        key={item.id || `m-${idx}`}
                        className={`imagegen-model-tab${
                          isTabActive ? " active" : ""
                        }${item.enabled === false ? " disabled" : ""}`}
                        onClick={() => selectActiveModel(idx)}
                        role="tab"
                        aria-selected={isTabActive}
                        title={
                          item.model ? `${tabLabel} (${item.model})` : tabLabel
                        }
                      >
                        {item.model ? (
                          <ModelBrandIcon
                            model={item.model}
                            size={13}
                            className="imagegen-model-tab-icon"
                          />
                        ) : null}
                        {isPrimary ? (
                          <span
                            className="imagegen-model-tab-star"
                            title={t("settings.imagegenPrimaryBadge", {
                              defaultValue: "Primary default model",
                            })}
                          >
                            <BadgeCheck size={12} strokeWidth={2} />
                          </span>
                        ) : null}
                        <span>{tabLabel}</span>
                        {currentModelList.length > 1 ? (
                          <button
                            type="button"
                            className="imagegen-model-tab-close"
                            onClick={(e) => {
                              e.stopPropagation();
                              removeModelItem(idx);
                            }}
                            // 绑定/预检在途时禁止删除：结果还没落地就把目标挪走，
                            // 用户会以为绑好了，实际被丢弃。
                            disabled={draftSaving || comfyBinding}
                            title={t("settings.imagegenDeleteModel", {
                              defaultValue: "Delete model",
                            })}
                            aria-label={t("settings.imagegenDeleteModel", {
                              defaultValue: "Delete model",
                            })}
                          >
                            <X size={11} />
                          </button>
                        ) : null}
                      </div>
                    );
                  })}
                </div>

                <div
                  style={{
                    display: "flex",
                    gap: 6,
                    alignItems: "center",
                    justifyContent: "flex-end",
                    flexWrap: "wrap",
                  }}
                >
                  <CustomSelect
                    value=""
                    options={modelAddOptions}
                    onChange={(val) => {
                      if (val === "__custom__") {
                        addCustomModel();
                        return;
                      }
                      const template = IMAGE_GEN_TEMPLATES.find(
                        (t) => t.id === val,
                      );
                      if (template) addModelFromTemplate(template);
                    }}
                    disabled={draftSaving}
                    portal
                    dropdownMinWidth={320}
                  />
                </div>
              </div>
            ) : null}

            {/* 当前活跃模型控制条 */}
            <div className="imagegen-model-actions-bar">
              <div className="imagegen-model-actions-title">
                <span style={{ color: "var(--text-muted)" }}>
                  {t("settings.imagegenActiveModelConfig", {
                    defaultValue: "Configuring:",
                  })}
                </span>
                <strong title={activeModelItem.model || undefined}>
                  {activeModelItem.name?.trim() ||
                    activeModelItem.model?.trim() ||
                    (draft.provider === "comfyui"
                      ? t("settings.imagegenComfyNewWorkflow", {
                          defaultValue: "新工作流",
                        })
                      : "新模型")}
                </strong>
                {isPrimaryActive ? (
                  <span
                    className="imagegen-model-primary-tag"
                    title={t("settings.imagegenPrimaryHint", {
                      defaultValue:
                        "Default model called when AI does not specify a specific model",
                    })}
                  >
                    <BadgeCheck size={13} strokeWidth={2} />
                    {t("settings.imagegenPrimaryBadge", {
                      defaultValue: "Default primary model",
                    })}
                  </span>
                ) : (
                  <button
                    type="button"
                    className="api-settings-form-btn secondary"
                    style={{
                      fontSize: 11,
                      padding: "1px 7px",
                      height: "auto",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                    }}
                    onClick={() => setAsPrimaryModel(safeModelIndex)}
                    disabled={draftSaving}
                    title={t("settings.imagegenPrimaryHint", {
                      defaultValue:
                        "Set this model as default primary when AI does not specify a model",
                    })}
                  >
                    <BadgeCheck size={12} strokeWidth={2} />
                    {t("settings.imagegenSetAsPrimary", {
                      defaultValue: "Set as default primary model",
                    })}
                  </button>
                )}
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 4,
                    cursor: "pointer",
                    fontSize: 11,
                    color: "var(--text-secondary)",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={activeModelItem.enabled !== false}
                    onChange={(e) =>
                      updateActiveModelItem("enabled", e.target.checked)
                    }
                    disabled={draftSaving}
                  />
                  {t("settings.imagegenModelEnabled", {
                    defaultValue: "Enable this model",
                  })}
                </label>
                {currentModelList.length > 1 ? (
                  <button
                    type="button"
                    className="icon-btn ghost danger"
                    style={{ width: 22, height: 22, padding: 0 }}
                    onClick={() => removeModelItem(safeModelIndex)}
                    // 同页签上的删除按钮：绑定在途时禁止，避免目标被挪走。
                    disabled={draftSaving || comfyBinding}
                    title={t("settings.imagegenDeleteModel", {
                      defaultValue: "Delete model",
                    })}
                  >
                    <Trash2 size={12} />
                  </button>
                ) : null}
              </div>
            </div>

            {/* 当前活跃模型的详细配置表单 */}
            <div className="api-settings-form-grid">
              {/* 模型标识 ID：标签行由 ApiModelCombobox 统一渲染，
                    右侧内联「按模型 ID 填充能力」，避免标签重复导致与右列错位 */}
              {draft.provider === "comfyui" ? (
                <div className="api-settings-field imagegen-comfy-current-field">
                  <div className="imagegen-comfy-current-row">
                    <div className="imagegen-comfy-current-main">
                      <span className="imagegen-comfy-current-label">
                        {t("settings.imagegenComfyCurrentWorkflow", {
                          defaultValue: "当前工作流",
                        })}
                      </span>
                      <strong
                        className="imagegen-comfy-current-name"
                        title={
                          comfyResolvedPath(activeModelItem.workflow) ||
                          undefined
                        }
                      >
                        {comfyBoundName(activeModelItem.workflow) ||
                          t("settings.imagegenComfyNotSelected", {
                            defaultValue: "尚未选择工作流",
                          })}
                      </strong>
                      <span className="imagegen-comfy-current-meta">
                        {activeModelItem.workflow
                          ? `${t("settings.imagegenComfySource", {
                              defaultValue: "来源",
                            })}: ${
                              comfyWorkflowSource(activeModelItem.workflow) ===
                              "canvas"
                                ? t("settings.imagegenComfySourceCanvas", {
                                    defaultValue: "ComfyUI 画布",
                                  })
                                : comfyWorkflowSource(
                                      activeModelItem.workflow,
                                    ) === "library"
                                  ? t("settings.imagegenComfySourceLibrary", {
                                      defaultValue: "Snow 已导入",
                                    })
                                  : t("settings.imagegenComfySourceInline", {
                                      defaultValue: "内联 JSON",
                                    })
                            }${
                              activeModelItem.model
                                ? ` · ${t("settings.imagegenComfyModelId", {
                                    defaultValue: "模型 ID",
                                  })}: ${activeModelItem.model}`
                                : ""
                            }`
                          : t("settings.imagegenComfyModelIdHint", {
                              defaultValue:
                                "ComfyUI 渠道的「模型」就是工作流名：选一个工作流，模型 ID 自动就是它。",
                            })}
                      </span>
                    </div>
                    <div className="imagegen-comfy-current-actions">
                      <button
                        type="button"
                        className="api-settings-form-btn secondary"
                        onClick={() => {
                          setComfyWorkflowPickerOpen((open) => !open);
                          setComfyManageOpen(false);
                        }}
                        disabled={draftSaving || comfyBinding}
                      >
                        {activeModelItem.workflow
                          ? t("settings.imagegenComfyChooseOrReplace", {
                              defaultValue: "选择/更换",
                            })
                          : t("settings.imagegenComfyChooseWorkflow", {
                              defaultValue: "选择工作流",
                            })}
                      </button>
                      <button
                        type="button"
                        className="imagegen-comfy-manage-link"
                        onClick={() => {
                          setComfyManageOpen((open) => !open);
                          setComfyWorkflowPickerOpen(false);
                        }}
                        disabled={draftSaving}
                      >
                        {t("settings.imagegenComfyManageWorkflows", {
                          defaultValue: "管理已接入的工作流（{{count}}）",
                          values: { count: currentModelList.length },
                        })}
                      </button>
                    </div>
                  </div>
                  {comfyWorkflowPickerOpen ? (
                    <div className="imagegen-comfy-picker">
                      <ApiModelCombobox
                        label={t("settings.imagegenComfyReplaceWorkflow", {
                          defaultValue: "更换当前工作流",
                        })}
                        value={activeModelItem.model}
                        placeholder={t("settings.imagegenComfyPickModel", {
                          defaultValue: "选择一个 ComfyUI 工作流…",
                        })}
                        disabled={draftSaving || comfyBinding}
                        models={comfyModelChoices}
                        knownModels={comfyModelSourceHints}
                        groups={comfyModelGroups}
                        groupOrder={comfyModelGroupOrder}
                        isLoading={comfyBusy}
                        error={null}
                        hasLoaded={!comfyBusy}
                        loadingText={t("settings.imagegenComfyPulling", {
                          defaultValue: "读取中…",
                        })}
                        noModelsText={t("settings.imagegenComfyEmpty", {
                          defaultValue:
                            "ComfyUI 没有画布工作流，工作流库也是空的。",
                        })}
                        retryText={t("settings.imagegenComfyPull", {
                          defaultValue: "刷新列表",
                        })}
                        onChange={(value) => {
                          if (!value.trim()) {
                            return;
                          }
                          pickComfyModel(value);
                          setComfyWorkflowPickerOpen(false);
                        }}
                        onRequestModels={() => void refreshComfyWorkflows()}
                        onRetry={() => void refreshComfyWorkflows(true)}
                      />
                      <div className="imagegen-comfy-picker-actions">
                        <small>
                          {t("settings.imagegenComfyReplaceHint", {
                            defaultValue: "选择后会替换当前这一项，不会新增。",
                          })}
                        </small>
                        <button
                          type="button"
                          className="imagegen-comfy-manage-link"
                          onClick={() => setComfyWorkflowPickerOpen(false)}
                        >
                          {t("settings.imagegenComfyPickerCancel", {
                            defaultValue: "取消",
                          })}
                        </button>
                      </div>
                    </div>
                  ) : null}
                  {renderComfyReadiness(
                    comfyItemWorkflow(activeModelItem),
                    reviewKey(activeModelItem),
                  )}
                  {activeModelItem.model.trim() &&
                  (activeModelItem.model !== COMFY_PLACEHOLDER_MODEL_ID ||
                    activeModelItem.workflow ||
                    draft.workflow) ? (
                    <WorkflowProfileEditor
                      onDismissAction={() => setLaunch(null)}
                      action={
                        launch?.id === activeModelItem.id
                          ? launch.action
                          : undefined
                      }
                      key={JSON.stringify([
                        launch?.token,
                        draft.id,
                        reviewKey(activeModelItem),
                      ])}
                      item={activeModelItem}
                      models={currentModelList}
                      directory={
                        comfyLoadedAt === comfyBaseUrl()
                          ? [
                              ...comfyModelChoices.map((choice) => choice.id),
                              ...channels
                                .filter((c) => c.id !== draft.id)
                                .flatMap((c) =>
                                  normalizeModelList(c).map((m) => m.model),
                                ),
                            ]
                          : undefined
                      }
                      prepareDirectory={() => refreshComfyWorkflows()}
                      reviewed={
                        reviewedItem(activeModelItem) ?? {
                          id: activeModelItem.id,
                          model: activeModelItem.model,
                        }
                      }
                      revisionContext={
                        reviewedProfiles.has(activeModelItem.id)
                          ? {
                              baseline: reviewedProfiles.get(
                                activeModelItem.id,
                              )!.execution,
                              channel: draft,
                            }
                          : undefined
                      }
                      endpoint={comfyEndpointKey(draft.baseUrl)}
                      workflow={comfyItemWorkflow(activeModelItem)}
                      paramMap={comfyItemParamMap(activeModelItem)}
                      previous={
                        reviewedProfiles.get(activeModelItem.id)?.item
                          .taskContract?.profile ??
                        activeModelItem.taskContract?.profile
                      }
                      disabled={draftSaving || comfyBinding}
                      invalid={
                        !parseAgentControlsJson(agentControlsText).ok ||
                        !parseTaskContractJson(taskContractText).ok
                      }
                      changed={!!profileProblem(activeModelItem)}
                      onApply={applyProfile}
                    />
                  ) : null}
                </div>
              ) : (
                <div className="api-settings-field span-2">
                  <ApiModelCombobox
                    label={t("settings.imagegenModel", {
                      defaultValue: "Model ID",
                    })}
                    labelAction={
                      capability ? (
                        <button
                          type="button"
                          className="api-settings-form-btn secondary"
                          style={{
                            fontSize: 11,
                            padding: "1px 7px",
                            height: "auto",
                            display: "inline-flex",
                            alignItems: "center",
                          }}
                          onClick={(event) => {
                            // 按钮位于 ApiModelCombobox 的 <label> 内：阻止标签
                            // 默认行为把点击转发给输入框（会误触发下拉列表）
                            event.preventDefault();
                            fillCapabilityFromModel();
                          }}
                          disabled={draftSaving}
                          title={t("settings.imagegenFillCapabilityHint", {
                            defaultValue:
                              "Overwrite default size / quality / thinking and supported ranges with the built-in capability profile for this model ID",
                          })}
                        >
                          <Wand2 size={11} style={{ marginRight: 4 }} />
                          {t("settings.imagegenFillCapability", {
                            defaultValue: "Fill from model ID",
                          })}
                        </button>
                      ) : null
                    }
                    value={activeModelItem.model}
                    placeholder={modelPlaceholder}
                    disabled={draftSaving}
                    models={draftModels}
                    isLoading={draftModelsLoading}
                    error={draftModelsError}
                    hasLoaded={
                      draftModels.length > 0 || Boolean(draftModelsError)
                    }
                    loadingText={t("settings.imagegenModelsLoading", {
                      defaultValue: "Loading image models...",
                    })}
                    noModelsText={t("settings.imagegenModelsEmpty", {
                      defaultValue:
                        "No image models found. Check base URL / API key, or enter model ID manually.",
                    })}
                    retryText={t("settings.imagegenModelsRetry", {
                      defaultValue: "Retry",
                    })}
                    onChange={(modelId) => commitActiveModelId(modelId)}
                    onRequestModels={() => void requestDraftModels()}
                    onRetry={() => void requestDraftModels()}
                    knownModels={KNOWN_IMAGE_MODELS.filter(
                      (entry) => entry.provider === draft.provider,
                    )}
                    previewBadgeText={t("settings.imagegenModelPreviewBadge", {
                      defaultValue: "Preview",
                    })}
                    deprecatedBadgeText={t(
                      "settings.imagegenCap.capDeprecated",
                      {
                        defaultValue: "Deprecated",
                      },
                    )}
                  />
                  {activeCaps.length > 0 ? (
                    <span className="imagegen-model-caps">
                      {activeCaps.map((cap) => (
                        <span className="imagegen-model-cap" key={cap}>
                          {t(`settings.imagegenCap.${cap}`)}
                        </span>
                      ))}
                    </span>
                  ) : null}
                </div>
              )}

              {/* 模型显示别名 */}
              <label className="api-settings-field">
                <ApiSettingsFieldLabel
                  hint={t("settings.imagegenModelAliasHint", {
                    defaultValue:
                      "Custom label shown on tabs for easier identification (shows model ID if empty)",
                  })}
                >
                  {t("settings.imagegenModelAlias", {
                    defaultValue: "Model display alias",
                  })}
                </ApiSettingsFieldLabel>
                <input
                  type="text"
                  readOnly={
                    isComfyui && !!activeModelItem.taskContract?.profile
                  }
                  value={activeModelItem.name ?? ""}
                  onChange={(e) =>
                    updateActiveModelItem("name", e.target.value)
                  }
                  placeholder={t("settings.imagegenModelAliasPlaceholder", {
                    defaultValue: "e.g. Ultra / Fast (optional)",
                  })}
                  disabled={draftSaving}
                  spellCheck={false}
                />
              </label>

              {/* 默认尺寸 */}
              <label className="api-settings-field imagegen-field-wide">
                <ApiSettingsFieldLabel
                  hint={
                    draft.provider === "comfyui"
                      ? t("settings.imagegenComfySizeHint", {
                          defaultValue:
                            "留空 = 沿用工作流模板尺寸；只有显式填写 WIDTHxHEIGHT 才会覆盖模板值",
                        })
                      : !isGeminiModel &&
                          supportsArbitraryOpenAISize(currentModelId)
                        ? `${t("settings.imagegenDefaultSizeHint", {
                            defaultValue:
                              "Gemini: image size (1K/2K/4K) or aspect ratio (16:9). OpenAI: e.g. 1024x1024",
                          })} ${t("settings.imagegenSizeLimitsHint", {
                            defaultValue:
                              "Rules: max side ≤3840px AND total pixels 655,360–8,294,400 (multiples of 16, aspect ≤3:1). Largest square is 2880x2880; 16:9 tops at 3840x2160; the 4K tier is the recommended size closest to the pixel cap for each ratio.",
                          })}`
                        : t("settings.imagegenDefaultSizeHint", {
                            defaultValue:
                              "Gemini: image size (1K/2K/4K) or aspect ratio (16:9). OpenAI: e.g. 1024x1024",
                          })
                  }
                >
                  {t("settings.imagegenDefaultSize", {
                    defaultValue: "Default size",
                  })}
                </ApiSettingsFieldLabel>
                {draft.provider === "comfyui" ? (
                  <div className="imagegen-editor-size-row">
                    <input
                      className="imagegen-size-input"
                      type="text"
                      value={activeModelItem.defaultSize ?? ""}
                      onChange={(e) =>
                        updateActiveModelItem("defaultSize", e.target.value)
                      }
                      placeholder={t("settings.imagegenComfySizePlaceholder", {
                        defaultValue: "留空 = 沿用模板",
                      })}
                      disabled={draftSaving}
                      spellCheck={false}
                    />
                  </div>
                ) : isGeminiModel ? (
                  <GeminiSizeControls
                    model={currentModelId}
                    defaultSize={activeModelItem.defaultSize ?? ""}
                    onUpdateSize={(size) =>
                      updateActiveModelItem("defaultSize", size)
                    }
                    disabled={draftSaving}
                    t={t}
                  />
                ) : supportsArbitraryOpenAISize(currentModelId) ? (
                  <GptImage2SizeControls
                    model={currentModelId}
                    defaultSize={activeModelItem.defaultSize ?? ""}
                    onUpdateSize={(size) =>
                      updateActiveModelItem("defaultSize", size)
                    }
                    disabled={draftSaving}
                    t={t}
                  />
                ) : (
                  <div className="imagegen-editor-size-row">
                    <input
                      className="imagegen-size-input"
                      type="text"
                      value={activeModelItem.defaultSize ?? ""}
                      onChange={(e) =>
                        updateActiveModelItem("defaultSize", e.target.value)
                      }
                      placeholder="1024x1024"
                      disabled={draftSaving}
                      spellCheck={false}
                    />
                    <CustomSelect
                      value={
                        openaiStandardCaps(currentModelId).sizes.includes(
                          (activeModelItem.defaultSize ?? "").trim(),
                        )
                          ? (activeModelItem.defaultSize ?? "").trim()
                          : ""
                      }
                      options={[
                        {
                          value: "",
                          label: t("settings.imagegenSizePreset", {
                            defaultValue: "Preset",
                          }),
                        },
                        ...sizePresetOptions(
                          openaiStandardCaps(currentModelId).sizes,
                        ),
                      ]}
                      onChange={(preset) => {
                        if (preset) {
                          updateActiveModelItem("defaultSize", preset);
                        }
                      }}
                      disabled={draftSaving}
                      portal
                    />
                  </div>
                )}
              </label>

              {/* 默认质量（仅 OpenAI；ComfyUI 的质量由工作流决定） */}
              {!isGemini && draft.provider !== "comfyui" ? (
                <label className="api-settings-field">
                  <span className="api-settings-field-label">
                    {t("settings.imagegenDefaultQuality", {
                      defaultValue: "Default quality",
                    })}
                  </span>
                  <CustomSelect
                    value={activeModelItem.defaultQuality ?? ""}
                    options={(activeModelItem.supportedQualities?.trim()
                      ? [
                          "",
                          ...activeModelItem.supportedQualities
                            .split(/[,\s;/]+/)
                            .filter(Boolean),
                        ]
                      : openaiStandardCaps(currentModelId).quality
                    ).map((value) => {
                      const labelMap: Record<string, string> = {
                        "": t("settings.imagegenQualityAuto", {
                          defaultValue: "Auto",
                        }),
                        low: t("rightPanel.aiDrawing.qualityLow", {
                          defaultValue: "Low",
                        }),
                        medium: t("rightPanel.aiDrawing.qualityMedium", {
                          defaultValue: "Medium",
                        }),
                        high: t("rightPanel.aiDrawing.qualityHigh", {
                          defaultValue: "High",
                        }),
                        xhigh: t("rightPanel.aiDrawing.qualityXhigh", {
                          defaultValue: "Ultra High",
                        }),
                        max: t("rightPanel.aiDrawing.qualityMax", {
                          defaultValue: "Max",
                        }),
                        standard: t("rightPanel.aiDrawing.qualityStandard", {
                          defaultValue: "Standard",
                        }),
                        hd: t("rightPanel.aiDrawing.qualityHd", {
                          defaultValue: "HD",
                        }),
                      };
                      return {
                        value,
                        label: labelMap[value.toLowerCase()] ?? value,
                      };
                    })}
                    onChange={(value) =>
                      updateActiveModelItem("defaultQuality", value)
                    }
                    disabled={draftSaving}
                    portal
                  />
                </label>
              ) : null}

              {draft.provider === "openai" &&
              currentModelId.toLowerCase().includes("gpt-image-2.6") ? (
                <>
                  <label className="api-settings-field">
                    <span className="api-settings-field-label">
                      {t("settings.imagegenDefaultComplexity")}
                    </span>
                    <CustomSelect
                      value={activeModelItem.defaultComplexity ?? ""}
                      options={[
                        {
                          value: "",
                          label: t("settings.imagegenComplexityAuto"),
                        },
                        {
                          value: "low",
                          label: t("rightPanel.aiDrawing.qualityLow"),
                        },
                        {
                          value: "medium",
                          label: t("rightPanel.aiDrawing.qualityMedium"),
                        },
                        {
                          value: "high",
                          label: t("rightPanel.aiDrawing.qualityHigh"),
                        },
                      ]}
                      onChange={(value) =>
                        updateActiveModelItem("defaultComplexity", value)
                      }
                      disabled={draftSaving}
                      portal
                    />
                  </label>
                  <label className="api-settings-field">
                    <ApiSettingsFieldLabel
                      hint={t("settings.imagegenVectorAnimationHint")}
                    >
                      {t("settings.imagegenModelOutputFormat")}
                    </ApiSettingsFieldLabel>
                    <CustomSelect
                      value={activeModelItem.defaultOutputFormat ?? ""}
                      options={[
                        {
                          value: "",
                          label: t("settings.imagegenModelOutputChannel"),
                        },
                        ...["png", "jpeg", "webp", "svg", "gif"].map(
                          (value) => ({ value, label: value }),
                        ),
                      ]}
                      onChange={(value) =>
                        updateActiveModelItem("defaultOutputFormat", value)
                      }
                      disabled={draftSaving}
                      portal
                    />
                  </label>
                </>
              ) : null}

              {/* 支持宽高比 */}
              <label className="api-settings-field">
                <ApiSettingsFieldLabel
                  hint={
                    activeModelItem.supportedRatios?.trim()
                      ? t("settings.imagegenSupportedRatiosHint", {
                          defaultValue:
                            "Ratios available for this model (comma-separated, e.g. 1:1, 16:9, 9:16)",
                        })
                      : t("settings.imagegenCapabilityEmptyHint", {
                          defaultValue:
                            "Empty = unrestricted: the backend skips the check and lets any valid value through.",
                        })
                  }
                >
                  {t("settings.imagegenSupportedRatios", {
                    defaultValue: "Supported aspect ratios",
                  })}
                </ApiSettingsFieldLabel>
                <input
                  type="text"
                  value={activeModelItem.supportedRatios ?? ""}
                  onChange={(e) =>
                    updateActiveModelItem("supportedRatios", e.target.value)
                  }
                  placeholder="1:1, 16:9, 9:16, 4:3, 3:4, 21:9"
                  disabled={draftSaving}
                  spellCheck={false}
                />
              </label>

              {/* 支持分辨率 / 档位 */}
              <label className="api-settings-field">
                <ApiSettingsFieldLabel
                  hint={
                    activeModelItem.supportedResolutions?.trim()
                      ? t("settings.imagegenSupportedResolutionsHint", {
                          defaultValue:
                            "Resolution tiers or dimensions (e.g. 1K, 2K, 4K or 1024x1024)",
                        })
                      : t("settings.imagegenCapabilityEmptyHint", {
                          defaultValue:
                            "Empty = unrestricted: the backend skips the check and lets any valid value through.",
                        })
                  }
                >
                  {t("settings.imagegenSupportedResolutions", {
                    defaultValue: "Supported resolutions / tiers",
                  })}
                </ApiSettingsFieldLabel>
                <input
                  type="text"
                  value={activeModelItem.supportedResolutions ?? ""}
                  onChange={(e) =>
                    updateActiveModelItem(
                      "supportedResolutions",
                      e.target.value,
                    )
                  }
                  placeholder="1K, 2K, 4K 或 1024x1024, 1792x1024"
                  disabled={draftSaving}
                  spellCheck={false}
                />
              </label>

              {/* 支持思考强度（仅 Gemini：OpenAI Images API 无该请求参数） */}
              {isGeminiModel ? (
                <label className="api-settings-field imagegen-field-wide">
                  <ApiSettingsFieldLabel
                    hint={
                      activeModelItem.supportedThinking?.trim()
                        ? t("settings.imagegenSupportedThinkingHint", {
                            defaultValue:
                              "thinking_level values supported by this model (e.g. minimal, medium, high / minimal, high)",
                          })
                        : t("settings.imagegenCapabilityEmptyHint", {
                            defaultValue:
                              "Empty = unrestricted: the backend skips the check and lets any valid value through.",
                          })
                    }
                  >
                    {t("settings.imagegenSupportedThinking", {
                      defaultValue: "Supported thinking strength",
                    })}
                  </ApiSettingsFieldLabel>
                  <input
                    type="text"
                    value={activeModelItem.supportedThinking ?? ""}
                    onChange={(e) =>
                      updateActiveModelItem("supportedThinking", e.target.value)
                    }
                    placeholder="minimal, medium, high"
                    disabled={draftSaving}
                    spellCheck={false}
                  />
                </label>
              ) : null}

              {/* 支持画质 / 质量选项（仅 OpenAI：Gemini 无 quality 请求参数） */}
              {!isGemini ? (
                <label className="api-settings-field imagegen-field-wide">
                  <ApiSettingsFieldLabel
                    hint={
                      activeModelItem.supportedQualities?.trim()
                        ? t("settings.imagegenSupportedQualitiesHint", {
                            defaultValue:
                              "Qualities available for this model (comma-separated, e.g. low, medium, high, xhigh, max)",
                          })
                        : t("settings.imagegenCapabilityEmptyHint", {
                            defaultValue:
                              "Empty = unrestricted: the backend skips the check and lets any valid value through.",
                          })
                    }
                  >
                    {t("settings.imagegenSupportedQualities", {
                      defaultValue: "Supported qualities",
                    })}
                  </ApiSettingsFieldLabel>
                  <input
                    type="text"
                    value={activeModelItem.supportedQualities ?? ""}
                    onChange={(e) =>
                      updateActiveModelItem(
                        "supportedQualities",
                        e.target.value,
                      )
                    }
                    placeholder="low, medium, high, xhigh, max"
                    disabled={draftSaving}
                    spellCheck={false}
                  />
                </label>
              ) : null}

              {/* 自定义提示词说明与自动生成 */}
              <label className="api-settings-field imagegen-field-wide">
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    marginBottom: 4,
                  }}
                >
                  <ApiSettingsFieldLabel
                    hint={t("settings.imagegenCustomPromptHint", {
                      defaultValue:
                        "Directly injected into AI tool description to guide model on parameters and features.",
                    })}
                  >
                    {t("settings.imagegenCustomPrompt", {
                      defaultValue: "Custom prompt instructions for this model",
                    })}
                  </ApiSettingsFieldLabel>
                  <button
                    type="button"
                    className="api-settings-form-btn secondary"
                    style={{
                      fontSize: 11,
                      padding: "2px 8px",
                      height: "auto",
                    }}
                    onClick={() => {
                      const parts: string[] = [];
                      if (activeModelItem.model.trim()) {
                        parts.push(`模型：${activeModelItem.model.trim()}`);
                      }
                      if (activeModelItem.supportedRatios?.trim()) {
                        parts.push(
                          `支持宽高比：${activeModelItem.supportedRatios.trim()}`,
                        );
                      }
                      if (activeModelItem.supportedResolutions?.trim()) {
                        parts.push(
                          `支持分辨率：${activeModelItem.supportedResolutions.trim()}`,
                        );
                      }
                      if (activeModelItem.supportedThinking?.trim()) {
                        parts.push(
                          `支持思考强度：${activeModelItem.supportedThinking.trim()}`,
                        );
                      }
                      if (activeModelItem.defaultSize?.trim()) {
                        parts.push(
                          `默认尺寸：${activeModelItem.defaultSize.trim()}`,
                        );
                      }
                      if (activeModelItem.defaultQuality?.trim()) {
                        parts.push(
                          `默认质量：${activeModelItem.defaultQuality.trim()}`,
                        );
                      }
                      const result =
                        parts.length > 0 ? parts.join("；") + "。" : "";
                      if (result) {
                        updateActiveModelItem("customPrompt", result);
                      }
                    }}
                    disabled={draftSaving}
                    title={t("settings.imagegenAutoGeneratePrompt", {
                      defaultValue:
                        "Auto-generate prompt from parameters above",
                    })}
                  >
                    <Sparkles size={11} style={{ marginRight: 4 }} />
                    {t("settings.imagegenAutoGeneratePrompt", {
                      defaultValue: "Auto-generate prompt",
                    })}
                  </button>
                </div>
                <textarea
                  className="api-settings-field-textarea"
                  value={activeModelItem.customPrompt ?? ""}
                  onChange={(event) =>
                    updateActiveModelItem("customPrompt", event.target.value)
                  }
                  placeholder={t("settings.imagegenCustomPromptPlaceholder", {
                    defaultValue:
                      "Custom instructions and capability notes injected into imagegen-generate tool description...",
                  })}
                  rows={3}
                  disabled={draftSaving}
                  spellCheck={false}
                />
              </label>

              {/* 每个模型 = 一个 ComfyUI 工作流（一个渠道挂多个工作流） */}
              {draft.provider === "comfyui" ? (
                <details className="imagegen-comfy-expert">
                  <summary className="api-settings-field-hint">
                    {t("settings.imagegenComfyExpert", {
                      defaultValue:
                        "专家设置（通常不需要）：参数映射 / Agent 权限 / 任务契约",
                    })}
                  </summary>
                  <>
                    <label className="api-settings-field">
                      <span className="api-settings-field-label">
                        {t("settings.imagegenComfyWorkflow", {
                          defaultValue: "ComfyUI 工作流",
                        })}
                      </span>
                      <small className="api-settings-field-hint">
                        {comfyMessage ||
                          t("settings.imagegenComfyWorkflowBound", {
                            defaultValue:
                              "已由上面的模型选择绑定；留空则直接拿模型名当工作流标识。",
                          })}
                      </small>
                      <details>
                        <summary className="api-settings-field-hint">
                          高级：直接改工作流标识 / 内联 API JSON
                        </summary>
                        <textarea
                          className="api-settings-field-textarea"
                          value={activeModelItem.workflow ?? ""}
                          onChange={(event) =>
                            updateActiveModelItem(
                              "workflow",
                              event.target.value,
                            )
                          }
                          placeholder="anima-t2i.api.json · 或 ComfyUI 工作流名 · 或内联 API JSON"
                          rows={2}
                          disabled={draftSaving}
                          spellCheck={false}
                        />
                        <small className="api-settings-field-hint">
                          {comfyResolvedPath(activeModelItem.workflow)
                            ? `解析为：${comfyResolvedPath(activeModelItem.workflow)}`
                            : "只填逻辑名（库文件名或 ComfyUI 工作流名），真实路径由后端解析。"}
                        </small>
                      </details>
                    </label>
                    <label className="api-settings-field">
                      <span className="api-settings-field-label">
                        {t("settings.imagegenComfyParamMap", {
                          defaultValue: "参数映射",
                        })}
                      </span>
                      <small className="api-settings-field-hint">
                        留空 = 出图时从工作流图自动推导（prompt / negative /
                        seed / width / height）。
                      </small>
                      <details>
                        <summary className="api-settings-field-hint">
                          高级：手动覆盖参数映射
                        </summary>
                        <input
                          type="text"
                          value={activeModelItem.paramMap ?? ""}
                          onChange={(event) =>
                            updateActiveModelItem(
                              "paramMap",
                              event.target.value,
                            )
                          }
                          placeholder='留空 = 自动推导（例：{"prompt":"11.text"}）'
                          disabled={draftSaving}
                          spellCheck={false}
                        />
                      </details>
                    </label>
                    <label className="api-settings-field imagegen-field-wide">
                      <span className="api-settings-field-label">
                        agentControls（参数级 Agent 控制，JSON）
                      </span>
                      <small className="api-settings-field-hint">
                        按参数名声明 exposure / min / max / step / options /
                        recommended / description；留空 = 不声明。
                      </small>
                      <details>
                        <summary className="api-settings-field-hint">
                          高级：编辑 agentControls JSON（必须是 object）
                        </summary>
                        <textarea
                          className="api-settings-field-textarea"
                          value={agentControlsText}
                          onChange={(event) =>
                            updateAdvancedJson(
                              "agentControls",
                              event.target.value,
                            )
                          }
                          placeholder='例如 {"steps":{"exposure":"basic","min":1,"max":60,"step":1}}'
                          rows={4}
                          disabled={draftSaving}
                          spellCheck={false}
                        />
                      </details>
                      {agentControlsError ? (
                        <small
                          className="api-settings-field-hint"
                          style={{ color: "var(--danger, #e5484d)" }}
                        >
                          {agentControlsError}
                        </small>
                      ) : null}
                    </label>
                    <label className="api-settings-field imagegen-field-wide">
                      <span className="api-settings-field-label">
                        taskContract（任务契约，JSON）
                      </span>
                      <small className="api-settings-field-hint">
                        taskFamily 只能是 image；operation 只能是 t2i / i2i /
                        upscale / edit；留空 = 不声明。
                      </small>
                      <details>
                        <summary className="api-settings-field-hint">
                          高级：编辑 taskContract JSON（必须是
                          object，枚举需合法）
                        </summary>
                        <textarea
                          className="api-settings-field-textarea"
                          value={taskContractText}
                          onChange={(event) =>
                            updateAdvancedJson(
                              "taskContract",
                              event.target.value,
                            )
                          }
                          placeholder='例如 {"taskFamily":"image","operation":"t2i","outputs":{"adapter":"image"}}'
                          rows={4}
                          disabled={draftSaving}
                          spellCheck={false}
                        />
                      </details>
                      {taskContractError ? (
                        <small
                          className="api-settings-field-hint"
                          style={{ color: "var(--danger, #e5484d)" }}
                        >
                          {taskContractError}
                        </small>
                      ) : null}
                    </label>
                  </>
                </details>
              ) : null}
            </div>
          </div>
        </div>

        {/* 全局输出格式（仅 OpenAI 生效）：分组标题与字段名分开，
              避免同一屏出现两个「输出格式」；ComfyUI 的输出由工作流节点决定 */}
        {!isGemini && draft.provider !== "comfyui" ? (
          <div className="api-settings-form-section">
            <strong className="api-settings-form-section-title">
              {t("settings.imagegenOutputGroup", {
                defaultValue: "Output settings",
              })}
            </strong>
            <div className="api-settings-form-grid">
              <label className="api-settings-field">
                <span className="api-settings-field-label">
                  {t("settings.imagegenOutputFormat", {
                    defaultValue: "Output format",
                  })}
                </span>
                <CustomSelect
                  value={draft.outputFormat}
                  options={[
                    {
                      value: "",
                      label: t("settings.imagegenFormatDefault", {
                        defaultValue: "Default (png)",
                      }),
                    },
                    { value: "png", label: "png" },
                    { value: "jpeg", label: "jpeg" },
                    { value: "webp", label: "webp" },
                  ]}
                  onChange={(value) => updateDraft("outputFormat", value)}
                  disabled={draftSaving}
                  portal
                />
              </label>
            </div>
          </div>
        ) : null}

        {/* ComfyUI 原生路径不支持联网搜索 / 流式预览：整块隐藏，保留旧配置与其他渠道 */}
        {draft.provider !== "comfyui" ? (
          <div className="api-settings-form-section">
            <strong className="api-settings-form-section-title">
              {t("settings.imagegenAdvanced", {
                defaultValue: "Advanced",
              })}
            </strong>
            <div className="imagegen-toggle-list">
              {isGemini ? (
                <div className="imagegen-toggle-row">
                  <span className="imagegen-toggle-copy">
                    <span>
                      {t("settings.imagegenWebSearch", {
                        defaultValue: "Google Search grounding",
                      })}
                      <ApiSettingsHintIcon
                        hint={t("settings.imagegenWebSearchHint", {
                          defaultValue:
                            "Gemini native protocol only: let the model use real-time web information via google_search grounding",
                        })}
                      />
                    </span>
                    {!supportsWebSearch ? (
                      <small className="api-settings-field-hint">
                        {t("settings.imagegenWebSearchModelUnsupported", {
                          defaultValue:
                            "The current model ({model}) is not a Gemini image model — grounding is ignored. Pick a Gemini / Nano Banana model to enable it.",
                        }).replace("{model}", currentModelId || "—")}
                      </small>
                    ) : null}
                  </span>
                  <label className="toggle-switch">
                    <input
                      type="checkbox"
                      checked={draft.webSearch}
                      onChange={updateDraftEvent("webSearch")}
                      disabled={draftSaving || !supportsWebSearch}
                    />
                    <span className="toggle-slider" />
                  </label>
                </div>
              ) : (
                <div className="imagegen-toggle-row">
                  <span className="imagegen-toggle-copy">
                    <span>
                      {t("settings.imagegenWebSearch", {
                        defaultValue: "Google Search grounding",
                      })}
                      <ApiSettingsHintIcon
                        hint={t("settings.imagegenWebSearchProtocolOnly", {
                          defaultValue:
                            "Only available on the Gemini native protocol (google_search grounding). Switch this channel's provider to Google Gemini to enable it — OpenAI-compatible endpoints do not support web search.",
                        })}
                      />
                    </span>
                  </span>
                  <label className="toggle-switch">
                    <input type="checkbox" checked={false} disabled />
                    <span className="toggle-slider" />
                  </label>
                </div>
              )}

              <div className="imagegen-toggle-row">
                <span className="imagegen-toggle-copy">
                  <span>
                    {t("settings.imagegenStreaming", {
                      defaultValue: "Streaming preview",
                    })}
                    <ApiSettingsHintIcon
                      hint={t("settings.imagegenStreamingHint", {
                        defaultValue:
                          "Streaming: show intermediate preview images while generating; Non-streaming: show images once generation finishes (OpenAI gpt-image / Gemini Imagen)",
                      })}
                    />
                  </span>
                </span>
                <div
                  className="imagegen-stream-segmented"
                  role="group"
                  aria-label={t("settings.imagegenStreaming", {
                    defaultValue: "Streaming preview",
                  })}
                >
                  <button
                    type="button"
                    className={`imagegen-stream-segmented-btn${
                      draft.defaultStream ? " active" : ""
                    }`}
                    onClick={() => updateDraft("defaultStream", true)}
                    disabled={draftSaving}
                  >
                    {t("settings.imagegenStreamModeOn", {
                      defaultValue: "Streaming",
                    })}
                  </button>
                  <button
                    type="button"
                    className={`imagegen-stream-segmented-btn${
                      !draft.defaultStream ? " active" : ""
                    }`}
                    onClick={() => updateDraft("defaultStream", false)}
                    disabled={draftSaving}
                  >
                    {t("settings.imagegenStreamModeOff", {
                      defaultValue: "Non-streaming",
                    })}
                  </button>
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <div className="api-settings-page imagegen-tab-page" role="region">
      {/* 汇总卡片：参照 API 设置页（渠道数 / 已启用 / 最大并发生成数） */}
      <div className="api-settings-summary-grid imagegen-summary-grid">
        <div className="api-settings-summary-card">
          <Layers size={15} strokeWidth={1.8} />
          <span>{channels.length}</span>
          <small>
            {t("settings.imagegenChannels", { defaultValue: "Channels" })}
          </small>
        </div>
        <div className="api-settings-summary-card">
          <CircleCheck size={15} strokeWidth={1.8} />
          <span>{enabledCount}</span>
          <small>
            {t("settings.imagegenEnabled", { defaultValue: "Enabled" })}
          </small>
        </div>
        <div className="api-settings-summary-card imagegen-concurrency-card">
          <span className="imagegen-concurrency-head">
            <Gauge size={14} strokeWidth={1.8} />
            {t("settings.imagegenMaxConcurrent", {
              defaultValue: "Max concurrent generations",
            })}
            <ApiSettingsHintIcon
              hint={t("settings.imagegenMaxConcurrentHint", {
                defaultValue:
                  "When the agent requests several images at once, at most this many are generated in parallel; the rest wait in the queue. Lower it if your provider rate-limits image requests.",
              })}
            />
          </span>
          <div className="imagegen-concurrency-control">
            <button
              type="button"
              className="icon-btn ghost"
              onClick={() => void updateMaxConcurrent(maxConcurrent - 1)}
              disabled={
                isBusy || maxConcurrent <= IMAGE_GEN_MAX_CONCURRENT_RANGE.min
              }
              aria-label={t("settings.imagegenMaxConcurrentDecrease", {
                defaultValue: "Decrease max concurrent generations",
              })}
              title={t("settings.imagegenMaxConcurrentDecrease", {
                defaultValue: "Decrease max concurrent generations",
              })}
            >
              <Minus size={13} strokeWidth={2} aria-hidden="true" />
            </button>
            <input
              type="number"
              min={IMAGE_GEN_MAX_CONCURRENT_RANGE.min}
              max={IMAGE_GEN_MAX_CONCURRENT_RANGE.max}
              value={maxConcurrent}
              onChange={(event) => {
                const parsed = Number(event.target.value);
                if (Number.isFinite(parsed)) {
                  void updateMaxConcurrent(parsed);
                }
              }}
              disabled={isBusy}
              aria-label={t("settings.imagegenMaxConcurrent", {
                defaultValue: "Max concurrent generations",
              })}
            />
            <button
              type="button"
              className="icon-btn ghost"
              onClick={() => void updateMaxConcurrent(maxConcurrent + 1)}
              disabled={
                isBusy || maxConcurrent >= IMAGE_GEN_MAX_CONCURRENT_RANGE.max
              }
              aria-label={t("settings.imagegenMaxConcurrentIncrease", {
                defaultValue: "Increase max concurrent generations",
              })}
              title={t("settings.imagegenMaxConcurrentIncrease", {
                defaultValue: "Increase max concurrent generations",
              })}
            >
              +
            </button>
            <span className="imagegen-concurrency-range">
              {IMAGE_GEN_MAX_CONCURRENT_RANGE.min}–
              {IMAGE_GEN_MAX_CONCURRENT_RANGE.max}
            </span>
          </div>
        </div>
        <div className="api-settings-summary-card imagegen-concurrency-card imagegen-timeout-card">
          <span className="imagegen-concurrency-head">
            <Clock size={14} strokeWidth={1.8} />
            {t("settings.imagegenTimeout", {
              defaultValue: "Generation timeout (s)",
            })}
            <ApiSettingsHintIcon
              hint={t("settings.imagegenTimeoutHint", {
                defaultValue:
                  "Max wait time per generation/edit request (including streaming). Complex prompts or 2K/4K output can take several minutes — raise this if requests time out.",
              })}
            />
          </span>
          <div className="imagegen-concurrency-control">
            <button
              type="button"
              className="icon-btn ghost"
              onClick={() => void updateTimeoutSecs(timeoutSecs - 30)}
              disabled={isBusy || timeoutSecs <= IMAGE_GEN_TIMEOUT_RANGE.min}
              aria-label={t("settings.imagegenTimeoutDecrease", {
                defaultValue: "Decrease generation timeout",
              })}
              title={t("settings.imagegenTimeoutDecrease", {
                defaultValue: "Decrease generation timeout",
              })}
            >
              −
            </button>
            <input
              type="number"
              min={IMAGE_GEN_TIMEOUT_RANGE.min}
              max={IMAGE_GEN_TIMEOUT_RANGE.max}
              step={30}
              value={timeoutSecs}
              onChange={(event) => {
                const parsed = Number(event.target.value);
                if (Number.isFinite(parsed)) {
                  void updateTimeoutSecs(parsed);
                }
              }}
              disabled={isBusy}
              aria-label={t("settings.imagegenTimeout", {
                defaultValue: "Generation timeout (s)",
              })}
            />
            <button
              type="button"
              className="icon-btn ghost"
              onClick={() => void updateTimeoutSecs(timeoutSecs + 30)}
              disabled={isBusy || timeoutSecs >= IMAGE_GEN_TIMEOUT_RANGE.max}
              aria-label={t("settings.imagegenTimeoutIncrease", {
                defaultValue: "Increase generation timeout",
              })}
              title={t("settings.imagegenTimeoutIncrease", {
                defaultValue: "Increase generation timeout",
              })}
            >
              +
            </button>
            <span className="imagegen-concurrency-range">
              {IMAGE_GEN_TIMEOUT_RANGE.min}–{IMAGE_GEN_TIMEOUT_RANGE.max}
            </span>
          </div>
        </div>
        <div className="api-settings-summary-card imagegen-concurrency-card imagegen-mode-card">
          <span className="imagegen-concurrency-head">
            <Layers size={14} strokeWidth={1.8} />
            {t("settings.imagegenExecutionMode", {
              defaultValue: "Execution mode",
            })}
          </span>
          <div className="imagegen-concurrency-control imagegen-mode-control">
            <CustomSelect
              value={executionMode}
              options={[
                {
                  value: "auto",
                  label: t("settings.imagegenExecutionModeAuto", {
                    defaultValue: "Auto",
                  }),
                },
                {
                  value: "sync",
                  label: t("settings.imagegenExecutionModeSync", {
                    defaultValue: "Sync",
                  }),
                },
                {
                  value: "async",
                  label: t("settings.imagegenExecutionModeAsync", {
                    defaultValue: "Async",
                  }),
                },
              ]}
              onChange={(mode) =>
                void updateExecutionMode(mode as ImageGenExecutionMode)
              }
              disabled={isBusy}
              portal
            />
          </div>
        </div>
      </div>

      {/* 操作区：与 LLM 模型页一致的操作栏（搜索位于表格工具栏内） */}
      <div className="api-settings-actions">
        <ComfyAppsEntry
          channels={channels}
          disabled={isBusy}
          onOpen={(channel, index, action) =>
            openEditEditor(channel, index, action, true)
          }
          onAdd={() => {
            openAddEditor();
            applyTemplate("template-comfyui-native");
            setComfyManageOpen(true);
          }}
        />
        <button
          type="button"
          className="api-settings-action-btn primary"
          onClick={openAddEditor}
          disabled={isBusy}
        >
          <Plus size={15} strokeWidth={1.8} />
          <span>
            {t("settings.imagegenAddChannel", {
              defaultValue: "Add channel",
            })}
          </span>
        </button>
        <button
          type="button"
          className="api-settings-action-btn secondary"
          onClick={() => void transfer.pickImport()}
          disabled={isBusy}
        >
          {transfer.isTransferring ? (
            <Loader2 size={15} className="spin" />
          ) : (
            <Download size={15} strokeWidth={1.8} />
          )}
          <span>
            {t("settings.apiImportFile", { defaultValue: "Import config" })}
          </span>
        </button>
      </div>

      {/* 渠道表格：复用 API 设置表格样式 */}
      <div className="api-settings-table-panel imagegen-table-panel">
        <div className="api-settings-table-toolbar">
          <label className="api-settings-table-search">
            <Search size={14} strokeWidth={1.8} aria-hidden="true" />
            <input
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder={t("settings.imagegenSearchPlaceholder", {
                defaultValue: "Search channels, models, or base URLs",
              })}
              aria-label={t("settings.imagegenSearchPlaceholder", {
                defaultValue: "Search channels",
              })}
              disabled={isLoading && channels.length === 0}
            />
          </label>
        </div>

        {/* 多选操作：导出 / 删除（与 LLM 模型表格一致） */}
        <ApiSettingsSelectionBar
          count={selectedChannelCount}
          isBusy={isBusy}
          onExport={() => void transfer.exportSelected(selectedChannelIds)}
          onDelete={() => setBulkDeletePending(true)}
          onClear={() => setSelectedChannelIds([])}
        />

        <div className="api-settings-table-wrap">
          {isLoading ? (
            <div className="api-settings-empty">
              <Loader2 size={16} className="spin" />
              {t("settings.imagegenModelsLoading", {
                defaultValue: "Loading...",
              })}
            </div>
          ) : channels.length === 0 ? (
            <div className="api-settings-empty imagegen-empty-state">
              <ImageIcon size={28} strokeWidth={1.4} aria-hidden="true" />
              <span>
                {t("settings.imagegenNoChannels", {
                  defaultValue:
                    'No channels yet. Click "Add channel" to create one.',
                })}
              </span>
            </div>
          ) : filteredChannels.length === 0 ? (
            <div className="api-settings-empty imagegen-empty-state">
              <SearchX size={24} strokeWidth={1.5} aria-hidden="true" />
              <span>
                {t("settings.imagegenSearchEmpty", {
                  defaultValue: "No channels match your search.",
                })}
              </span>
            </div>
          ) : (
            <table className="api-settings-table">
              <thead>
                <tr>
                  <th className="api-settings-table-order" />
                  <th className="api-settings-table-select">
                    <input
                      type="checkbox"
                      checked={isAllFilteredSelected}
                      ref={(element) => {
                        if (element) {
                          element.indeterminate = isPartiallySelected;
                        }
                      }}
                      onChange={toggleSelectAll}
                      title={t("settings.apiSelectAll", {
                        defaultValue: "Select all",
                      })}
                      aria-label={t("settings.apiSelectAll", {
                        defaultValue: "Select all",
                      })}
                    />
                  </th>
                  <th>
                    {t("settings.tableStatus", { defaultValue: "Status" })}
                  </th>
                  <th>{t("settings.tableName", { defaultValue: "Name" })}</th>
                  <th>
                    {t("settings.imagegenBaseUrl", {
                      defaultValue: "Base URL",
                    })}
                  </th>
                  <th>
                    {t("settings.imagegenModel", { defaultValue: "Model" })}
                  </th>
                  <th>
                    {t("settings.imagegenProvider", {
                      defaultValue: "Provider",
                    })}
                  </th>
                  <th className="api-settings-table-actions-col">
                    {t("settings.tableActions", { defaultValue: "Actions" })}
                  </th>
                </tr>
              </thead>
              <tbody>
                {filteredChannels.map((channel) => {
                  const isGemini = channel.provider === "gemini";
                  const statusLabel = channel.enabled
                    ? t("settings.imagegenEnabled", {
                        defaultValue: "Enabled",
                      })
                    : t("settings.imagegenDisabled", {
                        defaultValue: "Disabled",
                      });
                  const isSelected = selectedChannelIdSet.has(channel.id);
                  const isDragging = reorder.draggingName === channel.id;
                  const isDropTarget = reorder.dropTargetName === channel.id;
                  const rowClassName = [
                    isSelected && "is-selected",
                    isDragging && "is-dragging",
                    isDropTarget &&
                      (reorder.dropPlacement === "before"
                        ? "is-drop-before"
                        : "is-drop-after"),
                  ]
                    .filter(Boolean)
                    .join(" ");
                  return (
                    <tr
                      key={channel.id}
                      {...reorder.getDropTargetProps(channel.id)}
                      {...{ [API_CONFIG_ROW_ATTRIBUTE]: channel.id }}
                      className={rowClassName || undefined}
                    >
                      <td className="api-settings-table-order">
                        <span
                          className="api-settings-drag-handle"
                          {...reorder.getDragHandleProps(channel.id)}
                          title={t("settings.apiDragToReorder", {
                            defaultValue: "Drag to reorder",
                          })}
                        >
                          <GripVertical size={13} strokeWidth={1.8} />
                        </span>
                      </td>
                      <td className="api-settings-table-select">
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleChannelSelection(channel.id)}
                          aria-label={t("settings.apiSelectProfile", {
                            defaultValue: "Select {name}",
                          }).replace("{name}", channelLabel(channel))}
                        />
                      </td>
                      <td>
                        <label
                          className="toggle-switch api-settings-table-switch"
                          title={t("settings.imagegenToggleHint", {
                            defaultValue:
                              "Click to enable or disable this channel",
                          })}
                          aria-label={t("settings.imagegenToggleHint", {
                            defaultValue:
                              "Click to enable or disable this channel",
                          })}
                        >
                          <input
                            type="checkbox"
                            checked={channel.enabled}
                            onChange={() => void toggleEnabled(channel)}
                            disabled={isBusy}
                          />
                          <span className="toggle-slider" />
                          <span>{statusLabel}</span>
                        </label>
                      </td>
                      <td className="cell-name">
                        <button
                          className="cell-name-button"
                          onClick={() => openEditEditor(channel)}
                          type="button"
                          title={t("settings.edit", { defaultValue: "Edit" })}
                          aria-label={t("settings.apiEditProfile", {
                            defaultValue: "Edit {name}",
                          }).replace("{name}", channelLabel(channel))}
                        >
                          <strong>{channelLabel(channel)}</strong>
                          <small className="profile-name-hint">
                            {channel.id}
                          </small>
                        </button>
                      </td>
                      <td className="cell-url">
                        {channel.baseUrl.trim() ||
                          t("settings.imagegenDefaultEndpoint", {
                            defaultValue: "Provider default",
                          })}
                      </td>
                      <td>
                        <span className="imagegen-table-model">
                          {channel.model ? (
                            <ModelBrandIcon
                              model={channel.model}
                              size={13}
                              className="imagegen-table-model-icon"
                            />
                          ) : null}
                          <span className="imagegen-table-model-id">
                            {channel.model || "-"}
                          </span>
                          {channel.models && channel.models.length > 1 ? (
                            <span
                              className="imagegen-model-more-tag"
                              title={channel.models
                                .map((item) => item.model)
                                .join("\n")}
                            >
                              {t("settings.imagegenMoreModels", {
                                defaultValue: "+{count} models",
                              }).replace(
                                "{count}",
                                String(channel.models.length - 1),
                              )}
                            </span>
                          ) : null}
                        </span>
                      </td>
                      <td>
                        <span
                          className={`badge method imagegen-provider-badge${
                            isGemini ? " gemini" : ""
                          }`}
                        >
                          {isGemini
                            ? t("settings.imagegenProviderGemini", {
                                defaultValue: "Gemini",
                              })
                            : channel.provider === "novelai"
                              ? t("settings.imagegenProviderNovelai", {
                                  defaultValue: "NovelAI",
                                })
                              : channel.provider === "comfyui"
                                ? t("settings.imagegenProviderComfyui", {
                                    defaultValue: "ComfyUI (local)",
                                  })
                                : t("settings.imagegenProviderOpenai", {
                                    defaultValue: "OpenAI",
                                  })}
                        </span>
                      </td>
                      <td className="api-settings-table-actions-col">
                        <div className="api-settings-table-actions">
                          <button
                            className="icon-btn ghost"
                            onClick={() => reorder.moveUp(channel.id)}
                            disabled={!reorder.canMoveUp(channel.id) || isBusy}
                            type="button"
                            title={t("settings.apiMoveUp", {
                              defaultValue: "Move up",
                            })}
                            aria-label={t("settings.apiMoveUp", {
                              defaultValue: "Move up",
                            })}
                          >
                            <ChevronUp size={13} strokeWidth={1.8} />
                          </button>
                          <button
                            className="icon-btn ghost"
                            onClick={() => reorder.moveDown(channel.id)}
                            disabled={
                              !reorder.canMoveDown(channel.id) || isBusy
                            }
                            type="button"
                            title={t("settings.apiMoveDown", {
                              defaultValue: "Move down",
                            })}
                            aria-label={t("settings.apiMoveDown", {
                              defaultValue: "Move down",
                            })}
                          >
                            <ChevronDown size={13} strokeWidth={1.8} />
                          </button>
                          <button
                            className="icon-btn ghost"
                            onClick={() => void duplicateChannel(channel)}
                            type="button"
                            title={t("settings.duplicate", {
                              defaultValue: "Duplicate",
                            })}
                            aria-label={t("settings.duplicate", {
                              defaultValue: "Duplicate",
                            })}
                            disabled={isBusy}
                          >
                            <Copy size={13} strokeWidth={1.8} />
                          </button>
                          <button
                            className="icon-btn ghost"
                            onClick={() => openEditEditor(channel)}
                            type="button"
                            title={t("settings.edit", { defaultValue: "Edit" })}
                            aria-label={t("settings.edit", {
                              defaultValue: "Edit",
                            })}
                            disabled={isBusy}
                          >
                            <Pencil size={13} strokeWidth={1.8} />
                          </button>
                          <button
                            className="icon-btn ghost danger"
                            onClick={() => requestRemoveChannel(channel)}
                            type="button"
                            title={t("settings.delete", {
                              defaultValue: "Delete",
                            })}
                            aria-label={t("settings.delete", {
                              defaultValue: "Delete",
                            })}
                            disabled={isBusy}
                          >
                            <Trash2 size={13} strokeWidth={1.8} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {searchQuery.trim() && filteredChannels.length > 0 ? (
          <span className="api-settings-search-count">
            {t("settings.imagegenSearchResultCount", {
              defaultValue: "Found {count} channel(s)",
            }).replace("{count}", String(filteredChannels.length))}
          </span>
        ) : null}
      </div>

      <Modal
        open={editorOpen}
        title={
          comfyManageOpen && draft?.provider === "comfyui"
            ? profileMessage("apps") + " · " + channelLabel(draft)
            : isNewChannel
              ? t("settings.imagegenAddChannelTitle", {
                  defaultValue: "Add channel",
                })
              : `${t("settings.imagegenEditChannelTitle", {
                  defaultValue: "Edit channel",
                })}: ${draft ? channelLabel(draft) : ""}`
        }
        titleHint={t("settings.imagegenEditorInfo", {
          defaultValue:
            "Each channel is fully independent: provider, base URL, API key, model and defaults.",
        })}
        closeLabel={t("settings.cancel", { defaultValue: "Cancel" })}
        onClose={closeEditor}
        closeDisabled={draftSaving}
        size="large"
        className="api-settings-editor-modal imagegen-editor-modal"
        footer={
          <div className="api-settings-form-actions imagegen-editor-actions">
            <ApiSettingsFormActions
              isSaving={draftSaving}
              saveDisabled={invalidRequest}
              onCancel={closeEditor}
              onSave={() => void saveDraft()}
              saveLabel={
                isNewChannel
                  ? t("settings.imagegenAddChannel", {
                      defaultValue: "Add channel",
                    })
                  : t("settings.imagegenSaveChannel", {
                      defaultValue: "Save channel",
                    })
              }
            />
          </div>
        }
      >
        {renderDraftPanel()}
      </Modal>

      <ConfirmDialog
        open={channelPendingDeletion !== null}
        title={t("settings.imagegenDeleteChannelTitle", {
          defaultValue: "Delete channel",
        })}
        message={t("settings.imagegenDeleteConfirm", {
          values: {
            name: channelPendingDeletion
              ? channelLabel(channelPendingDeletion)
              : "",
          },
          defaultValue: `Delete channel "${
            channelPendingDeletion ? channelLabel(channelPendingDeletion) : ""
          }"?`,
        })}
        confirmLabel={t("settings.delete", { defaultValue: "Delete" })}
        cancelLabel={t("settings.cancel", { defaultValue: "Cancel" })}
        onConfirm={() => void confirmRemoveChannel()}
        onCancel={() => setChannelPendingDeletion(null)}
        variant="danger"
      />

      {/* 导入文件存在同名渠道时的处理方式 */}
      <ImportConflictModal
        open={transfer.pendingImport !== null}
        totalCount={transfer.pendingImport?.totalCount ?? 0}
        conflictNames={transfer.pendingImport?.conflictNames ?? []}
        isBusy={transfer.isTransferring}
        onCancel={transfer.cancelImport}
        onOverwrite={() => void transfer.resolveImport("overwrite")}
        onDuplicate={() => void transfer.resolveImport("duplicate")}
      />

      <ConfigTransferChoiceModal {...transfer.choiceModalProps} />

      {/* 批量删除已选渠道（与 LLM 模型表格一致） */}
      <ConfirmDialog
        open={bulkDeletePending}
        title={t("settings.imagegenDeleteSelectedTitle", {
          defaultValue: "Delete channels",
        })}
        message={t("settings.imagegenDeleteSelectedConfirm", {
          defaultValue:
            "Delete {count} selected channel(s)? This cannot be undone.",
        }).replace("{count}", String(selectedChannelCount))}
        confirmLabel={t("settings.delete", { defaultValue: "Delete" })}
        cancelLabel={t("settings.cancel", { defaultValue: "Cancel" })}
        isConfirming={isSaving}
        onConfirm={() => void confirmRemoveSelected()}
        onCancel={() => setBulkDeletePending(false)}
        variant="danger"
      />

      {/* 删除渠道内模型的确认（替代原生 window.confirm，与项目组件一致） */}
      <ConfirmDialog
        open={modelPendingDeletion !== null}
        title={t("settings.imagegenDeleteModel", {
          defaultValue: "Delete model",
        })}
        message={
          modelPendingDeletion !== null
            ? `${t("settings.imagegenDeleteModelConfirm", {
                defaultValue:
                  "Are you sure you want to remove this model config from the channel?",
              })} (${
                modelPendingDeletion.name?.trim() ||
                modelPendingDeletion.model.trim() ||
                modelPendingDeletion.id
              })`
            : ""
        }
        confirmLabel={t("settings.delete", { defaultValue: "Delete" })}
        cancelLabel={t("settings.cancel", { defaultValue: "Cancel" })}
        onConfirm={() => {
          if (modelPendingDeletion !== null) {
            confirmRemoveModelItem(modelPendingDeletion);
          }
        }}
        onCancel={() => setModelPendingDeletion(null)}
        variant="danger"
      />

      {/* 顶部模板替换已配置多模型的二次确认（避免静默清空） */}
      <ConfirmDialog
        open={templatePendingApply !== null}
        title={t("settings.imagegenTemplate", {
          defaultValue: "Preset template",
        })}
        message={t("settings.imagegenTemplateReplaceConfirm", {
          defaultValue:
            "Applying this template will REPLACE all models currently configured in this channel. Continue?",
        })}
        confirmLabel={t("settings.imagegenApplyTemplate", {
          defaultValue: "Apply template",
        })}
        cancelLabel={t("settings.cancel", { defaultValue: "Cancel" })}
        onConfirm={() => {
          if (templatePendingApply) {
            applyTemplate(templatePendingApply);
          }
          setTemplatePendingApply(null);
        }}
        onCancel={() => setTemplatePendingApply(null)}
        variant="warning"
      />

      <AutoDismissNotice
        message={error || status}
        tone={error ? "error" : "success"}
        onDismiss={() => {
          setError("");
          setStatus("");
        }}
        durationMs={error ? 6000 : 3000}
      />
    </div>
  );
}
