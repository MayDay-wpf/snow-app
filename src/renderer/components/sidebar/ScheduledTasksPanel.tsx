import {
  AlertCircle,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FileCode2,
  FolderKanban,
  Globe,
  Loader2,
  Pause,
  Pencil,
  Play,
  Plus,
  Repeat,
  RotateCw,
  SkipForward,
  Sparkles,
  Square,
  Trash2,
  Workflow,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useEscapeClose } from "../../hooks/useEscapeClose";
import { useI18n } from "../../i18n";
import { ApiSettingsHintIcon } from "./apiSettings/ApiSettingsFieldLabel";
import { useScheduledTasks } from "../../hooks/useScheduledTasks";
import { useSplitResize } from "../../hooks/useSplitResize";
import {
  hasActiveWorkflowRun,
  isWakeWhenClosed,
  validateSchedule,
} from "../../hooks/scheduledTasksStore";
import type {
  ApiConfigRecord,
  Model,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
  ScheduledTaskSchedule,
  ScheduledTaskType,
  ScheduledTaskWorkflow,
  ScheduledTaskWorkflowContextMode,
} from "../../../preload";
import { useChatConversationContext } from "../mainContent/chatMessages";
import {
  ScheduledTaskWorkflowCanvas,
  type ScheduledTaskWorkflowCanvasHandle,
} from "./scheduledTasks/ScheduledTaskWorkflowCanvas";
import { ScheduledTasksAiIllustration } from "./scheduledTasks/ScheduledTasksAiIllustration";
import { AutoDismissNotice } from "../AutoDismissNotice";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { CustomSelect } from "../common/CustomSelect";
import { THINKING_OPTIONS_BY_METHOD } from "../mainContent/chatInput/constants";
import {
  buildSegmentsHtml,
  createImageChipHtml,
  createMentionChipHtml,
  insertHtmlAtSelection,
  isEditableContentEmpty,
  parseContentSegments,
  readEditableContent,
  renumberImageChips,
  type FileTag,
  type ImageTag,
  type MentionTag,
} from "../mainContent/chatInput/fileTagUtils";
import {
  FileMentionPopup,
  type FileMentionPopupHandle,
} from "../mainContent/chatInput/FileMentionPopup";
import { ThinkingStrengthMenu } from "../mainContent/chatInput/ThinkingStrengthMenu";
import {
  getThinkingValueFromConfig,
  normalizeRequestMethod,
} from "../mainContent/chatInput/configThinking";
import { ApiModelCombobox } from "./apiSettings/ApiModelCombobox";
import {
  cronFromForm,
  formFromCron,
  parseCron,
  upcomingCronRuns,
  type CronForm,
} from "../../../shared/scheduleCron";

type CronFrequency = "minutes" | "hours" | "day" | "week" | "month" | "custom";
type TaskFilter = "all" | "project" | "global";
type TaskPanelMode = "details" | "create" | "edit";
type TaskStatusKey = "pending" | "running" | "completed" | "error" | "paused";
type RunMode = "prompt" | "workflow";
type ScheduledTasksTab = "ai" | "manage";

const createEmptyWorkflow = (): ScheduledTaskWorkflow => ({
  contextMode: "handoff",
  nodes: [],
  edges: [],
});

const CONTEXT_MODE_OPTIONS: ScheduledTaskWorkflowContextMode[] = [
  "handoff",
  "shared",
  "none",
];

type Translate = (
  key: string,
  options?: {
    defaultValue?: string;
    values?: Record<string, string | number>;
  },
) => string;

type ScheduledTasksPanelProps = {
  directoryId: string;
  directoryPath: string;
  onClose: () => void;
};

const PREVIEW_MAX_LEN = 160;
/** AI 生成页提交后到会话接管的过渡时长（毫秒）。 */
const AI_TRANSITION_MS = 620;

const previewPrompt = (prompt: string): string => {
  const plain = prompt.replace(/\s+/g, " ").trim();
  if (plain.length <= PREVIEW_MAX_LEN) return plain;
  return `${plain.slice(0, PREVIEW_MAX_LEN)}…`;
};

/** 解析 ISO 时间戳或 epoch 毫秒；无效时返回 null。 */
const parseTimestamp = (value: string | undefined): Date | null => {
  if (!value) return null;
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? null : new Date(timestamp);
};

const formatAbsoluteTime = (
  value: string | undefined,
  locale: string,
): string | null => {
  const date = parseTimestamp(value);
  if (!date) return null;
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
};

/** cron 预览时间：带星期与具体时刻。 */
const formatCronRunTime = (timestamp: number, locale: string): string =>
  new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(timestamp));

const formatRelativeTime = (
  value: string | undefined,
  locale: string,
): string | null => {
  const date = parseTimestamp(value);
  if (!date) return null;

  const diffMs = date.getTime() - Date.now();
  const absoluteMs = Math.abs(diffMs);
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });

  if (absoluteMs < 60_000) {
    return formatter.format(Math.round(diffMs / 1_000), "second");
  }
  if (absoluteMs < 3_600_000) {
    return formatter.format(Math.round(diffMs / 60_000), "minute");
  }
  if (absoluteMs < 86_400_000) {
    return formatter.format(Math.round(diffMs / 3_600_000), "hour");
  }
  if (absoluteMs < 7 * 86_400_000) {
    return formatter.format(Math.round(diffMs / 86_400_000), "day");
  }
  return formatAbsoluteTime(value, locale);
};

const formatDuration = (durationMs: number, locale: string): string => {
  const safeDuration = Math.max(0, durationMs);
  if (safeDuration < 1_000) {
    return new Intl.NumberFormat(locale, {
      style: "unit",
      unit: "millisecond",
      unitDisplay: "short",
      maximumFractionDigits: 0,
    }).format(Math.max(1, Math.round(safeDuration)));
  }
  if (safeDuration < 60_000) {
    return new Intl.NumberFormat(locale, {
      style: "unit",
      unit: "second",
      unitDisplay: "short",
      maximumFractionDigits: 1,
    }).format(safeDuration / 1_000);
  }
  if (safeDuration < 3_600_000) {
    return new Intl.NumberFormat(locale, {
      style: "unit",
      unit: "minute",
      unitDisplay: "short",
      maximumFractionDigits: 1,
    }).format(safeDuration / 60_000);
  }
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit: "hour",
    unitDisplay: "short",
    maximumFractionDigits: 1,
  }).format(safeDuration / 3_600_000);
};

const formatSchedule = (
  schedule: ScheduledTaskSchedule,
  t: Translate,
  locale: string,
): string => {
  if (schedule.type === "once") {
    return (
      formatAbsoluteTime(schedule.executeAt, locale) ??
      t("scheduledTask.invalidSchedule", { defaultValue: "Invalid" })
    );
  }

  if (schedule.cron) {
    return t("scheduledTask.cronSchedule", {
      values: { expr: schedule.cron },
      defaultValue: `Cron ${schedule.cron}`,
    });
  }

  if (schedule.mode === "interval") {
    const interval = schedule.intervalMs ?? 0;
    const minutes = Math.round(interval / 60_000);
    if (minutes >= 60 && minutes % 60 === 0) {
      const hours = minutes / 60;
      return t("scheduledTask.everyHours", {
        values: { hours },
        defaultValue: `Every ${hours}h`,
      });
    }
    return t("scheduledTask.everyMinutes", {
      values: { minutes },
      defaultValue: `Every ${minutes}m`,
    });
  }

  const date = new Date(2000, 0, 1, schedule.hour ?? 0, schedule.minute ?? 0);
  const time = new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
  return t("scheduledTask.dailyAt", {
    values: { time },
    defaultValue: `Daily at ${time}`,
  });
};

/**
 * 在所有请求方法的思考强度选项里查找某值的显示标签（与聊天输入区共用
 * THINKING_OPTIONS_BY_METHOD，保证文案一致）；找不到时原样返回。
 */
const findThinkingOptionLabel = (value: string): string => {
  for (const method of Object.values(THINKING_OPTIONS_BY_METHOD)) {
    const option = method.find((candidate) => candidate.value === value);
    if (option) return option.label;
  }
  return value;
};

const getTaskStatusKey = (task: ScheduledTaskRecord): TaskStatusKey => {
  if (task.paused) return "paused";
  return task.status;
};

const getTasksForFilter = (
  tasks: ScheduledTaskRecord[],
  filter: TaskFilter,
): ScheduledTaskRecord[] => {
  if (filter === "global") {
    return tasks.filter((task) => task.directoryId === "");
  }
  if (filter === "project") {
    return tasks.filter((task) => task.directoryId !== "");
  }
  return tasks;
};

const pad2 = (value: number): string => value.toString().padStart(2, "0");

/** 调度时间选择器选项（00-23 / 00-59）。 */
const HOUR_OPTIONS = Array.from({ length: 24 }, (_, hour) => ({
  value: hour.toString(),
  label: pad2(hour),
}));
const MINUTE_OPTIONS = Array.from({ length: 60 }, (_, minute) => ({
  value: minute.toString(),
  label: pad2(minute),
}));

const toLocalDateTimeInput = (timestamp: number): string => {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(
    date.getDate(),
  )}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
};

export function ScheduledTasksPanel({
  directoryId,
  directoryPath,
  onClose,
}: ScheduledTasksPanelProps): React.JSX.Element {
  const { locale, t } = useI18n();
  const {
    containerRef: layoutRef,
    width: sidebarWidth,
    onResizeStart: handleResizeStart,
  } = useSplitResize({
    variableName: "--scheduled-tasks-split-width",
    storageKey: "snow:scheduled-tasks:sidebar-width",
    defaultWidth: 320,
  });
  const {
    tasks,
    createTask,
    updateTask,
    removeTask,
    clearTasks,
    clearGlobalTasks,
    togglePauseTask,
    setTaskWakeWhenClosed,
    runTaskNow,
    cancelWorkflowRun,
    isExecutorReady,
  } = useScheduledTasks(directoryId, directoryPath);
  const { handleSelectConversation, buildFromContent } =
    useChatConversationContext();

  const [activeTab, setActiveTab] = useState<ScheduledTasksTab>("ai");
  const [aiRequest, setAiRequest] = useState("");
  const [isAiTransitioning, setIsAiTransitioning] = useState(false);
  const [isAiMentionOpen, setIsAiMentionOpen] = useState(false);
  const [aiMentionQuery, setAiMentionQuery] = useState("");
  const [aiMentionPopupStyle, setAiMentionPopupStyle] =
    useState<React.CSSProperties>({});
  const [filter, setFilter] = useState<TaskFilter>("all");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [panelMode, setPanelMode] = useState<TaskPanelMode>("details");

  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  // 运行方式：单提示词 / 工作流画布
  const [runMode, setRunMode] = useState<RunMode>("prompt");
  const [workflowDraft, setWorkflowDraft] =
    useState<ScheduledTaskWorkflow>(createEmptyWorkflow);
  const workflowCanvasRef = useRef<ScheduledTaskWorkflowCanvasHandle>(null);
  const [isMentionOpen, setIsMentionOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState("");
  const [mentionPopupStyle, setMentionPopupStyle] =
    useState<React.CSSProperties>({});
  const [taskType, setTaskType] = useState<ScheduledTaskType>("once");
  const [taskScope, setTaskScope] = useState<"project" | "global">(
    directoryId ? "project" : "global",
  );
  const [executeAtLocal, setExecuteAtLocal] = useState(() =>
    toLocalDateTimeInput(Date.now() + 60_000),
  );
  // 重复调度：cron 可视化表单
  const [cronFrequency, setCronFrequency] = useState<CronFrequency>("day");
  const [cronMinuteEvery, setCronMinuteEvery] = useState("30");
  const [cronHourEvery, setCronHourEvery] = useState("1");
  const [cronHourMinute, setCronHourMinute] = useState("0");
  const [cronHour, setCronHour] = useState("9");
  const [cronMinute, setCronMinute] = useState("0");
  const [cronMonthDay, setCronMonthDay] = useState("1");
  const [cronWeekdays, setCronWeekdays] = useState<number[]>([1]);
  const [cronCustom, setCronCustom] = useState("");
  // 应用关闭后仍执行（系统调度唤醒）
  const [wakeWhenClosed, setWakeWhenClosed] = useState(false);
  // pre-script (optional)
  const [preScriptOpen, setPreScriptOpen] = useState(false);
  const [preScript, setPreScript] = useState("");
  const [preScriptTimeout, setPreScriptTimeout] = useState("60");
  const [runOnScriptError, setRunOnScriptError] = useState(false);

  const [apiConfigs, setApiConfigs] = useState<ApiConfigRecord[]>([]);
  const [selectedApiProfile, setSelectedApiProfile] = useState("");
  const [basicModelOverride, setBasicModelOverride] = useState("");
  const [advancedModelOverride, setAdvancedModelOverride] = useState("");
  const [thinkingStrength, setThinkingStrength] = useState("");
  const [isThinkingMenuOpen, setIsThinkingMenuOpen] = useState(false);
  const [modelOptions, setModelOptions] = useState<Model[]>([]);
  const [isLoadingModelOptions, setIsLoadingModelOptions] = useState(false);
  const [modelOptionsError, setModelOptionsError] = useState<string | null>(
    null,
  );
  const [loadedModelsFor, setLoadedModelsFor] = useState<string | null>(null);

  const [formError, setFormError] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  /** 正在编辑的任务 id（panelMode === "edit" 时有效）。 */
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const [clearOpen, setClearOpen] = useState(false);
  const [clearGlobalOpen, setClearGlobalOpen] = useState(false);
  const [copiedPromptId, setCopiedPromptId] = useState<string | null>(null);

  const copyPromptTimerRef = useRef<number | null>(null);
  const modelRequestIdRef = useRef(0);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const promptInputRef = useRef<HTMLDivElement | null>(null);
  const mentionPopupRef = useRef<FileMentionPopupHandle>(null);
  const mentionStartOffsetRef = useRef<number>(-1);
  const promptDraggingRef = useRef(false);
  const thinkingMenuRef = useRef<HTMLDivElement | null>(null);
  const aiRequestRef = useRef<HTMLDivElement | null>(null);
  const aiMentionPopupRef = useRef<FileMentionPopupHandle>(null);
  const aiMentionStartOffsetRef = useRef<number>(-1);
  const aiTransitionTimerRef = useRef<number | null>(null);

  const globalTasks = useMemo(
    () => tasks.filter((task) => task.directoryId === ""),
    [tasks],
  );
  const projectTasks = useMemo(
    () => tasks.filter((task) => task.directoryId !== ""),
    [tasks],
  );
  const visibleTasks = useMemo(
    () => getTasksForFilter(tasks, filter),
    [filter, tasks],
  );
  const selectedTask = useMemo(
    () => tasks.find((task) => task.id === selectedTaskId) ?? null,
    [selectedTaskId, tasks],
  );
  // 节点会话已被删除时的提示
  const [nodeConversationMissing, setNodeConversationMissing] = useState(false);
  const dismissNodeConversationMissing = useCallback(
    () => setNodeConversationMissing(false),
    [],
  );
  const openWorkflowNodeConversation = useCallback(
    async (conversationId: string): Promise<void> => {
      const record = await window.snow
        .getChatConversation(conversationId)
        .catch(() => null);
      if (!record) {
        setNodeConversationMissing(true);
        return;
      }
      setNodeConversationMissing(false);
      void handleSelectConversation(conversationId);
      onClose();
    },
    [handleSelectConversation, onClose],
  );
  const deleteTarget = useMemo(
    () => tasks.find((task) => task.id === deleteTargetId) ?? null,
    [deleteTargetId, tasks],
  );

  const activeConfig = useMemo(
    () => apiConfigs.find((config) => config.isActive) ?? null,
    [apiConfigs],
  );
  const selectedConfig = useMemo((): ApiConfigRecord | null => {
    if (selectedApiProfile) {
      return (
        apiConfigs.find(
          (config) => config.profileName === selectedApiProfile,
        ) ?? null
      );
    }
    return activeConfig;
  }, [activeConfig, apiConfigs, selectedApiProfile]);

  const requestMethod = normalizeRequestMethod(selectedConfig?.requestMethod);
  const thinkingOptions = THINKING_OPTIONS_BY_METHOD[requestMethod];
  const profileThinkingValue = useMemo(
    () => (selectedConfig ? getThinkingValueFromConfig(selectedConfig) : null),
    [selectedConfig],
  );
  const profileThinkingLabel = useMemo(() => {
    if (!profileThinkingValue) return null;
    return findThinkingOptionLabel(profileThinkingValue);
  }, [profileThinkingValue]);

  // "默认（继承 Profile 当前值）"选项文案，思考强度触发按钮与菜单共用
  const inheritThinkingLabel = profileThinkingLabel
    ? t("scheduledTask.defaultWithValue", {
        values: { value: profileThinkingLabel },
        defaultValue: `Default (${profileThinkingLabel})`,
      })
    : t("scheduledTask.optionDefault", {
        defaultValue: "Default",
      });

  const resetModelOptions = useCallback((): void => {
    modelRequestIdRef.current += 1;
    setModelOptions([]);
    setIsLoadingModelOptions(false);
    setModelOptionsError(null);
    setLoadedModelsFor(null);
  }, []);

  /** cron 可视化表单 → 状态（编辑任务回填）。 */
  const applyCronForm = useCallback((form: CronForm): void => {
    switch (form.kind) {
      case "minutes":
        setCronFrequency("minutes");
        setCronMinuteEvery(String(form.every));
        break;
      case "hours":
        setCronFrequency("hours");
        setCronHourEvery(String(form.every));
        setCronHourMinute(String(form.minute));
        break;
      case "day":
        setCronFrequency("day");
        setCronHour(String(form.hour));
        setCronMinute(String(form.minute));
        break;
      case "week":
        setCronFrequency("week");
        setCronWeekdays(form.weekdays.length > 0 ? form.weekdays : [1]);
        setCronHour(String(form.hour));
        setCronMinute(String(form.minute));
        break;
      case "month":
        setCronFrequency("month");
        setCronMonthDay(String(form.day));
        setCronHour(String(form.hour));
        setCronMinute(String(form.minute));
        break;
      case "custom":
        setCronFrequency("custom");
        setCronCustom(form.expression);
        break;
    }
  }, []);

  /** 任务调度 → 表单草稿；旧 interval / daily 尽力映射到 cron 预设。 */
  const applyScheduleToForm = useCallback(
    (schedule: ScheduledTaskSchedule): void => {
      const executeAtMs = schedule.executeAt
        ? Date.parse(schedule.executeAt)
        : Number.NaN;
      setExecuteAtLocal(
        toLocalDateTimeInput(
          Number.isNaN(executeAtMs) ? Date.now() + 60_000 : executeAtMs,
        ),
      );
      const cron = schedule.cron?.trim();
      if (cron) {
        applyCronForm(formFromCron(cron));
        return;
      }
      if (schedule.mode === "interval") {
        const intervalMs = schedule.intervalMs ?? 5 * 60_000;
        const hours = intervalMs / 3_600_000;
        if (Number.isInteger(hours) && hours >= 1 && hours <= 23) {
          setCronFrequency("hours");
          setCronHourEvery(String(hours));
          setCronHourMinute("0");
          return;
        }
        const minutes = Math.round(intervalMs / 60_000);
        setCronFrequency("minutes");
        setCronMinuteEvery(String(Math.min(59, Math.max(1, minutes))));
        return;
      }
      // 旧 daily 模式
      setCronFrequency("day");
      setCronHour(String(schedule.hour ?? 9));
      setCronMinute(String(schedule.minute ?? 0));
    },
    [applyCronForm],
  );

  const resetFormDraft = useCallback((): void => {
    setName("");
    setPrompt("");
    setRunMode("prompt");
    setWorkflowDraft(createEmptyWorkflow());
    const promptEditor = promptInputRef.current;
    if (promptEditor) {
      promptEditor.innerHTML = "";
      promptEditor.dataset.empty = "true";
    }
    setIsMentionOpen(false);
    setMentionQuery("");
    mentionStartOffsetRef.current = -1;
    setTaskType("once");
    setTaskScope(directoryId ? "project" : "global");
    setExecuteAtLocal(toLocalDateTimeInput(Date.now() + 60_000));
    setCronFrequency("day");
    setCronMinuteEvery("30");
    setCronHourEvery("1");
    setCronHourMinute("0");
    setCronHour("9");
    setCronMinute("0");
    setCronMonthDay("1");
    setCronWeekdays([1]);
    setCronCustom("");
    setWakeWhenClosed(false);
    setPreScriptOpen(false);
    setPreScript("");
    setPreScriptTimeout("60");
    setRunOnScriptError(false);
    setSelectedApiProfile("");
    setBasicModelOverride("");
    setAdvancedModelOverride("");
    setThinkingStrength("");
    setFormError(null);
    resetModelOptions();
  }, [directoryId, resetModelOptions]);

  /** 进入完整编辑模式：用任务当前的全部字段填充表单草稿。 */
  const startEditTask = useCallback(
    (task: ScheduledTaskRecord): void => {
      setName(task.name);
      // 工作流任务的 prompt 是节点摘要，不回填到提示词编辑器
      setPrompt(task.workflow ? "" : task.prompt);
      setRunMode(task.workflow ? "workflow" : "prompt");
      setWorkflowDraft(task.workflow ?? createEmptyWorkflow());
      setIsMentionOpen(false);
      setMentionQuery("");
      mentionStartOffsetRef.current = -1;
      setTaskScope(task.directoryId ? "project" : "global");

      const schedule = task.schedule;
      setTaskType(schedule.type);
      applyScheduleToForm(schedule);
      setWakeWhenClosed(schedule.wakeWhenClosed === true);

      setSelectedApiProfile(task.apiProfile ?? "");
      setBasicModelOverride(task.basicModel ?? "");
      setAdvancedModelOverride(task.model ?? "");
      setThinkingStrength(task.thinkingStrength ?? "");
      setPreScript(task.preScript ?? "");
      setPreScriptTimeout(
        task.preScriptTimeoutMs
          ? String(Math.round(task.preScriptTimeoutMs / 1000))
          : "60",
      );
      setRunOnScriptError(task.runOnScriptError ?? false);
      setPreScriptOpen(Boolean(task.preScript));
      resetModelOptions();
      setFormError(null);
      setEditingTaskId(task.id);
      setSelectedTaskId(task.id);
      setPanelMode("edit");
    },
    [applyScheduleToForm, resetModelOptions],
  );

  /** 取消编辑，回到任务详情。 */
  const cancelEditTask = useCallback((): void => {
    setEditingTaskId(null);
    resetFormDraft();
    setPanelMode("details");
  }, [resetFormDraft]);

  const handleAiCloseMention = useCallback((): void => {
    setIsAiMentionOpen(false);
    setAiMentionQuery("");
    aiMentionStartOffsetRef.current = -1;
  }, []);

  /** AI 生成页提交：先播放过渡动画，再把描述交给新会话，由内置工具创建任务。 */
  const submitAiRequest = useCallback((): void => {
    const requirement = aiRequest.trim();
    if (!requirement || isAiTransitioning) return;
    handleAiCloseMention();
    setIsAiTransitioning(true);
    // 尊重系统“减少动态效果”：保留极短占位，避免动画拖慢操作
    const reducedMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    aiTransitionTimerRef.current = window.setTimeout(
      () => {
        aiTransitionTimerRef.current = null;
        setAiRequest("");
        setIsAiTransitioning(false);
        onClose();
        buildFromContent(
          t("scheduledTask.ai.prompt", {
            values: { request: requirement },
            defaultValue:
              'Create a scheduled task for me.\n\nMy description:\n{{request}}\n\nFill in the task name, the prompt to run, and the schedule, then create it with the config-manage tool (action=set, scope=scheduledTasks, key="new"). Ask me first if anything is unclear.',
          }),
        );
      },
      reducedMotion ? 80 : AI_TRANSITION_MS,
    );
  }, [
    aiRequest,
    buildFromContent,
    handleAiCloseMention,
    isAiTransitioning,
    onClose,
    t,
  ]);

  const syncAiRequestContent = useCallback((): void => {
    const editor = aiRequestRef.current;
    if (!editor) {
      return;
    }
    const content = readEditableContent(editor);
    setAiRequest(content);
    editor.dataset.empty = isEditableContentEmpty(content) ? "true" : "false";
  }, []);

  const deleteAiMentionQuery = useCallback((): void => {
    const editor = aiRequestRef.current;
    if (!editor || aiMentionStartOffsetRef.current < 0) {
      return;
    }
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) {
      return;
    }
    const range = selection.getRangeAt(0);
    if (range.startContainer.nodeType !== Node.TEXT_NODE) {
      return;
    }
    const textNode = range.startContainer as Text;
    const currentOffset = range.startOffset;
    const start = aiMentionStartOffsetRef.current - 1;
    if (start < 0 || currentOffset <= start) {
      return;
    }
    range.setStart(textNode, start);
    range.setEnd(textNode, currentOffset);
    range.deleteContents();
    selection.removeAllRanges();
    selection.addRange(range);
    aiMentionStartOffsetRef.current = -1;
  }, []);

  const checkAiInputTriggers = useCallback((): void => {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) {
      handleAiCloseMention();
      return;
    }
    const range = selection.getRangeAt(0);
    const node = range.startContainer;
    if (node.nodeType !== Node.TEXT_NODE) {
      handleAiCloseMention();
      return;
    }
    const offset = range.startOffset;
    const textBefore = (node.textContent ?? "").slice(0, offset);
    const mentionMatch = textBefore.match(/(?:^|\s)@([^\s]*)$/);
    if (!mentionMatch) {
      handleAiCloseMention();
      return;
    }
    const queryText = mentionMatch[1];
    const atOffset = offset - queryText.length - 1;
    setIsAiMentionOpen(true);
    setAiMentionQuery(queryText);
    aiMentionStartOffsetRef.current = atOffset + 1;
  }, [handleAiCloseMention]);

  const insertAiFileTag = useCallback(
    (tag: MentionTag): void => {
      aiRequestRef.current?.focus();
      insertHtmlAtSelection(createMentionChipHtml(tag));
      syncAiRequestContent();
    },
    [syncAiRequestContent],
  );

  const handleAiMentionSelect = useCallback(
    (tag: MentionTag): void => {
      deleteAiMentionQuery();
      insertAiFileTag(tag);
    },
    [deleteAiMentionQuery, insertAiFileTag],
  );

  const handleAiMentionSelectBatch = useCallback(
    (tags: MentionTag[]): void => {
      deleteAiMentionQuery();
      tags.forEach(insertAiFileTag);
    },
    [deleteAiMentionQuery, insertAiFileTag],
  );

  const replaceAiMentionQuery = useCallback(
    (relativePath: string): void => {
      const editor = aiRequestRef.current;
      if (!editor || aiMentionStartOffsetRef.current < 0) {
        return;
      }
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0) {
        return;
      }
      const range = selection.getRangeAt(0);
      if (range.startContainer.nodeType !== Node.TEXT_NODE) {
        return;
      }
      const textNode = range.startContainer as Text;
      const currentOffset = range.startOffset;
      const start = aiMentionStartOffsetRef.current;
      if (currentOffset < start) {
        return;
      }
      range.setStart(textNode, start);
      range.setEnd(textNode, currentOffset);
      range.deleteContents();
      selection.removeAllRanges();
      selection.addRange(range);
      if (relativePath) {
        document.execCommand("insertText", false, `${relativePath}/`);
      }
      checkAiInputTriggers();
    },
    [checkAiInputTriggers],
  );

  const handleAiInput = useCallback((): void => {
    syncAiRequestContent();
    checkAiInputTriggers();
  }, [checkAiInputTriggers, syncAiRequestContent]);

  const handleAiPaste = useCallback(
    (event: React.ClipboardEvent<HTMLDivElement>): void => {
      event.preventDefault();
      const rawText = event.clipboardData.getData("text/plain");
      // @ 面板打开时粘贴的是查询词：去掉首尾空白/换行，避免光标被换行移出文本节点
      const text = isAiMentionOpen ? rawText.trim() : rawText;
      if (!text) {
        return;
      }
      document.execCommand("insertText", false, text);
      syncAiRequestContent();
      checkAiInputTriggers();
    },
    [checkAiInputTriggers, isAiMentionOpen, syncAiRequestContent],
  );

  const handleAiRequestClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>): void => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      if (!target.closest<HTMLElement>("[data-chip-remove='true']")) {
        return;
      }
      target.parentElement?.remove();
      syncAiRequestContent();
    },
    [syncAiRequestContent],
  );

  const handleAiRequestKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>): void => {
      // @ 面板打开时优先由面板处理；Enter 不提交，避免把未选完的引用发出去
      if (isAiMentionOpen) {
        aiMentionPopupRef.current?.handleKeyDown(event);
        return;
      }
      if (event.key !== "Enter" || event.shiftKey) {
        return;
      }
      const nativeEvent = event.nativeEvent as unknown as {
        isComposing?: boolean;
        keyCode?: number;
      };
      if (nativeEvent.isComposing || nativeEvent.keyCode === 229) {
        return;
      }
      event.preventDefault();
      submitAiRequest();
    },
    [isAiMentionOpen, submitAiRequest],
  );

  // 被编辑的任务被删除/清除时自动退出编辑模式
  useEffect(() => {
    if (
      editingTaskId !== null &&
      !tasks.some((task) => task.id === editingTaskId)
    ) {
      cancelEditTask();
    }
  }, [cancelEditTask, editingTaskId, tasks]);

  // 进入编辑时把任务提示词还原为编辑器内容（含 chip）
  useEffect(() => {
    if (panelMode !== "edit") return;
    const editor = promptInputRef.current;
    if (!editor) return;
    editor.innerHTML = buildSegmentsHtml(parseContentSegments(prompt));
    renumberImageChips(editor);
    editor.dataset.empty = isEditableContentEmpty(prompt) ? "true" : "false";
    // 仅在进入编辑时还原，输入过程不覆盖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelMode, editingTaskId]);

  useEffect(() => {
    if (!directoryId && taskScope === "project") {
      setTaskScope("global");
    }
  }, [directoryId, taskScope]);

  useEffect(() => {
    if (!directoryId && filter === "project") {
      setFilter("all");
    }
  }, [directoryId, filter]);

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

  // 进入页面时初始化一次选择：有可见任务则选中它并展示详情，否则直接进入新建。
  useEffect(() => {
    setFormError(null);
    const selectedIsVisible = visibleTasks.some(
      (task) => task.id === selectedTaskId,
    );
    if (visibleTasks.length > 0) {
      setSelectedTaskId(
        selectedIsVisible ? selectedTaskId : visibleTasks[0].id,
      );
      setPanelMode("details");
      return;
    }

    setSelectedTaskId(null);
    setPanelMode("create");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (visibleTasks.length === 0) {
      if (selectedTaskId !== null) {
        setSelectedTaskId(null);
      }
      if (tasks.length === 0 && panelMode !== "create") {
        setPanelMode("create");
      }
      return;
    }

    if (!visibleTasks.some((task) => task.id === selectedTaskId)) {
      setSelectedTaskId(visibleTasks[0].id);
    }
  }, [panelMode, selectedTaskId, tasks.length, visibleTasks]);

  useEffect(() => {
    if (activeTab !== "manage" || panelMode === "details") return;
    const frame = window.requestAnimationFrame(() => {
      nameInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeTab, panelMode]);

  // 切回 AI 页时按草稿还原编辑器内容（含文件 chip），输入过程不覆盖
  useEffect(() => {
    if (activeTab !== "ai") return;
    const editor = aiRequestRef.current;
    if (!editor) return;
    editor.innerHTML = buildSegmentsHtml(parseContentSegments(aiRequest));
    renumberImageChips(editor);
    editor.dataset.empty = isEditableContentEmpty(aiRequest) ? "true" : "false";
    // 仅在切换 Tab 时还原，避免每次输入重置光标
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab]);

  useEffect(() => {
    if (activeTab !== "ai") return;
    const frame = window.requestAnimationFrame(() => {
      aiRequestRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeTab]);

  // @ 提及弹层跟随当前编辑器定位（任务表单提示词 / AI 描述共用一套弹层）
  useEffect(() => {
    const useAiEditor = isAiMentionOpen;
    if (!isMentionOpen && !isAiMentionOpen) {
      return;
    }

    const updateMentionPopupPosition = (): void => {
      const editor = useAiEditor
        ? aiRequestRef.current
        : promptInputRef.current;
      if (!editor) {
        return;
      }
      const rect = editor.getBoundingClientRect();
      const nextStyle: React.CSSProperties = {
        position: "fixed",
        left: rect.left,
        right: "auto",
        bottom: window.innerHeight - rect.top + 4,
        width: rect.width,
        marginBottom: 0,
        zIndex: 10000,
      };
      if (useAiEditor) {
        setAiMentionPopupStyle(nextStyle);
      } else {
        setMentionPopupStyle(nextStyle);
      }
    };

    updateMentionPopupPosition();
    window.addEventListener("resize", updateMentionPopupPosition);
    const scrollContainer = (
      useAiEditor ? aiRequestRef.current : promptInputRef.current
    )?.closest(".scheduled-tasks-form-scroll, .scheduled-tasks-ai");
    scrollContainer?.addEventListener(
      "scroll",
      updateMentionPopupPosition,
      true,
    );
    return () => {
      window.removeEventListener("resize", updateMentionPopupPosition);
      scrollContainer?.removeEventListener(
        "scroll",
        updateMentionPopupPosition,
        true,
      );
    };
  }, [isAiMentionOpen, isMentionOpen]);

  useEffect(() => {
    let cancelled = false;
    window.snow
      .listApiConfigs()
      .then((configs) => {
        if (!cancelled) setApiConfigs(configs);
      })
      .catch(() => {
        if (!cancelled) setApiConfigs([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(
    () => () => {
      if (copyPromptTimerRef.current !== null) {
        window.clearTimeout(copyPromptTimerRef.current);
      }
      if (aiTransitionTimerRef.current !== null) {
        window.clearTimeout(aiTransitionTimerRef.current);
      }
      modelRequestIdRef.current += 1;
    },
    [],
  );

  const handleCopyPrompt = useCallback(
    (taskId: string, taskPrompt: string): void => {
      void navigator.clipboard?.writeText(taskPrompt).catch(() => undefined);
      setCopiedPromptId(taskId);
      if (copyPromptTimerRef.current !== null) {
        window.clearTimeout(copyPromptTimerRef.current);
      }
      copyPromptTimerRef.current = window.setTimeout(() => {
        setCopiedPromptId(null);
        copyPromptTimerRef.current = null;
      }, 1_500);
    },
    [],
  );

  const handleCloseMention = useCallback((): void => {
    setIsMentionOpen(false);
    setMentionQuery("");
    mentionStartOffsetRef.current = -1;
  }, []);

  const deleteMentionQuery = useCallback((): void => {
    const editor = promptInputRef.current;
    if (!editor || mentionStartOffsetRef.current < 0) {
      return;
    }
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) {
      return;
    }
    const range = selection.getRangeAt(0);
    if (range.startContainer.nodeType !== Node.TEXT_NODE) {
      return;
    }
    const textNode = range.startContainer as Text;
    const currentOffset = range.startOffset;
    const start = mentionStartOffsetRef.current - 1;
    if (start < 0 || currentOffset <= start) {
      return;
    }
    range.setStart(textNode, start);
    range.setEnd(textNode, currentOffset);
    range.deleteContents();
    selection.removeAllRanges();
    selection.addRange(range);
    mentionStartOffsetRef.current = -1;
  }, []);

  const checkPromptInputTriggers = useCallback((): void => {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) {
      handleCloseMention();
      return;
    }
    const range = selection.getRangeAt(0);
    const node = range.startContainer;
    if (node.nodeType !== Node.TEXT_NODE) {
      handleCloseMention();
      return;
    }
    const offset = range.startOffset;
    const textBefore = (node.textContent ?? "").slice(0, offset);
    const mentionMatch = textBefore.match(/(?:^|\s)@([^\s]*)$/);
    if (!mentionMatch) {
      handleCloseMention();
      return;
    }
    const queryText = mentionMatch[1];
    const atOffset = offset - queryText.length - 1;
    setIsMentionOpen(true);
    setMentionQuery(queryText);
    mentionStartOffsetRef.current = atOffset + 1;
  }, [handleCloseMention]);

  const syncPromptContent = useCallback((): void => {
    const editor = promptInputRef.current;
    if (!editor) {
      return;
    }
    renumberImageChips(editor);
    const content = readEditableContent(editor);
    setPrompt(content);
    editor.dataset.empty = isEditableContentEmpty(content) ? "true" : "false";
  }, []);

  const insertPromptFileTag = useCallback(
    (tag: MentionTag): void => {
      promptInputRef.current?.focus();
      insertHtmlAtSelection(createMentionChipHtml(tag));
      syncPromptContent();
    },
    [syncPromptContent],
  );

  const insertPromptImageFile = useCallback(
    (file: File): void => {
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = typeof reader.result === "string" ? reader.result : "";
        if (!dataUrl) {
          return;
        }
        const mimeMatch = file.type.match(/^image\/([a-z0-9+.-]+)$/i);
        const extension = mimeMatch ? mimeMatch[1].split("+")[0] : "png";
        const imageTag: ImageTag = {
          name: `image.${extension}`,
          dataUrl,
        };
        promptInputRef.current?.focus();
        insertHtmlAtSelection(createImageChipHtml(imageTag));
        syncPromptContent();
      };
      reader.readAsDataURL(file);
    },
    [syncPromptContent],
  );

  const handlePromptPaste = useCallback(
    (event: React.ClipboardEvent<HTMLDivElement>): void => {
      event.preventDefault();
      const imageFiles: File[] = [];
      for (const item of event.clipboardData.items) {
        if (item.kind === "file" && item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) {
            imageFiles.push(file);
          }
        }
      }
      if (imageFiles.length > 0) {
        promptInputRef.current?.focus();
        imageFiles.forEach(insertPromptImageFile);
        return;
      }
      const rawText = event.clipboardData.getData("text/plain");
      // @ 引用面板打开时粘贴的是查询词：去掉首尾空白/换行，避免光标被
      // 换行移出 @ 所在文本节点而不触发搜索。
      const text = isMentionOpen ? rawText.trim() : rawText;
      if (!text) {
        return;
      }
      document.execCommand("insertText", false, text);
      syncPromptContent();
      checkPromptInputTriggers();
    },
    [
      checkPromptInputTriggers,
      insertPromptImageFile,
      isMentionOpen,
      syncPromptContent,
    ],
  );

  const insertPromptExternalFiles = useCallback(
    (files: File[]): void => {
      if (files.length === 0) {
        return;
      }
      void window.snow
        .resolveDroppedFiles(files)
        .then((entries) => {
          if (entries.length === 0) {
            return;
          }
          const imageFiles: File[] = [];
          const fileTags: FileTag[] = [];
          entries.forEach((entry, index) => {
            const matchedFile = files[index];
            const isImage =
              !entry.isDirectory &&
              ((matchedFile?.type.startsWith("image/") ?? false) ||
                /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)$/i.test(entry.path));
            if (isImage && matchedFile) {
              imageFiles.push(matchedFile);
              return;
            }
            const name =
              entry.path.split(/[\\/]/).filter(Boolean).pop() || entry.path;
            fileTags.push({
              path: entry.path,
              name,
              isDirectory: entry.isDirectory,
            });
          });
          imageFiles.forEach(insertPromptImageFile);
          fileTags.forEach(insertPromptFileTag);
        })
        .catch(() => {
          // 解析失败时静默处理
        });
    },
    [insertPromptFileTag, insertPromptImageFile],
  );

  const handlePromptDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>): void => {
      event.preventDefault();
      promptDraggingRef.current = false;
      promptInputRef.current?.classList.remove("drag-over");

      const droppedFiles = Array.from(event.dataTransfer.files);
      if (droppedFiles.length > 0) {
        insertPromptExternalFiles(droppedFiles);
        return;
      }

      const jsonData = event.dataTransfer.getData("application/json");
      if (jsonData) {
        try {
          const parsed = JSON.parse(jsonData) as Record<string, unknown>;
          const createFileTag = (value: unknown): FileTag | null => {
            if (!value || typeof value !== "object") {
              return null;
            }
            const raw = value as Record<string, unknown>;
            if (typeof raw.path !== "string" || typeof raw.name !== "string") {
              return null;
            }
            const rawLines = raw.lines;
            const lines = Array.isArray(rawLines)
              ? rawLines
                  .map((line) =>
                    typeof line === "number"
                      ? line
                      : Number.parseInt(String(line), 10),
                  )
                  .filter((line) => Number.isFinite(line) && line > 0)
              : undefined;
            return {
              path: raw.path,
              name: raw.name,
              isDirectory: raw.isDirectory === true,
              lines: raw.isDirectory === true ? undefined : lines,
            };
          };

          if (parsed.type === "file-tags" && Array.isArray(parsed.tags)) {
            const tags = parsed.tags
              .map(createFileTag)
              .filter((tag): tag is FileTag => tag !== null);
            tags.forEach(insertPromptFileTag);
          } else {
            const tag = createFileTag(parsed);
            if (tag) {
              insertPromptFileTag(tag);
            }
          }
        } catch {
          // 忽略无效拖拽数据
        }
        return;
      }

      const plainText = event.dataTransfer.getData("text/plain");
      if (plainText.trim().length > 0) {
        promptInputRef.current?.focus();
        document.execCommand("insertText", false, plainText);
        syncPromptContent();
      }
    },
    [insertPromptExternalFiles, insertPromptFileTag, syncPromptContent],
  );

  const handlePromptDragOver = useCallback(
    (event: React.DragEvent<HTMLDivElement>): void => {
      const types = event.dataTransfer.types;
      const allowed =
        types.includes("application/json") ||
        types.includes("Files") ||
        types.includes("text/plain");
      if (!allowed) {
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      if (!promptDraggingRef.current) {
        promptDraggingRef.current = true;
        promptInputRef.current?.classList.add("drag-over");
      }
    },
    [],
  );

  const handlePromptDragLeave = useCallback(
    (event: React.DragEvent<HTMLDivElement>): void => {
      if (event.currentTarget !== event.target) {
        return;
      }
      promptDraggingRef.current = false;
      promptInputRef.current?.classList.remove("drag-over");
    },
    [],
  );

  const handleMentionSelect = useCallback(
    (tag: MentionTag): void => {
      deleteMentionQuery();
      insertPromptFileTag(tag);
    },
    [deleteMentionQuery, insertPromptFileTag],
  );

  const handleMentionSelectBatch = useCallback(
    (tags: MentionTag[]): void => {
      deleteMentionQuery();
      tags.forEach(insertPromptFileTag);
    },
    [deleteMentionQuery, insertPromptFileTag],
  );

  const replaceMentionQuery = useCallback(
    (relativePath: string): void => {
      const editor = promptInputRef.current;
      if (!editor || mentionStartOffsetRef.current < 0) {
        return;
      }
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0) {
        return;
      }
      const range = selection.getRangeAt(0);
      if (range.startContainer.nodeType !== Node.TEXT_NODE) {
        return;
      }
      const textNode = range.startContainer as Text;
      const currentOffset = range.startOffset;
      const start = mentionStartOffsetRef.current;
      if (currentOffset < start) {
        return;
      }
      range.setStart(textNode, start);
      range.setEnd(textNode, currentOffset);
      range.deleteContents();
      selection.removeAllRanges();
      selection.addRange(range);
      if (relativePath) {
        document.execCommand("insertText", false, `${relativePath}/`);
      }
      checkPromptInputTriggers();
    },
    [checkPromptInputTriggers],
  );

  const handlePromptInput = useCallback((): void => {
    syncPromptContent();
    checkPromptInputTriggers();
  }, [checkPromptInputTriggers, syncPromptContent]);

  const handlePromptKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>): void => {
      if (isMentionOpen && mentionPopupRef.current?.handleKeyDown(event)) {
        return;
      }
    },
    [isMentionOpen],
  );

  const handlePromptClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>): void => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      const removeButton = target.closest<HTMLElement>(
        "[data-chip-remove='true']",
      );
      if (!removeButton) {
        return;
      }
      removeButton.parentElement?.remove();
      syncPromptContent();
    },
    [syncPromptContent],
  );

  const loadModelOptions = useCallback(
    async (force = false): Promise<void> => {
      if (!selectedConfig) return;
      const cacheKey = selectedConfig.profileName;
      if (isLoadingModelOptions || (!force && loadedModelsFor === cacheKey)) {
        return;
      }

      const requestId = ++modelRequestIdRef.current;
      setIsLoadingModelOptions(true);
      setModelOptionsError(null);
      try {
        const available = await window.snow.fetchAvailableModelsForConfig({
          baseUrl: selectedConfig.baseUrl,
          baseUrlMode: selectedConfig.baseUrlMode,
          apiKey: selectedConfig.apiKey,
          requestMethod: selectedConfig.requestMethod,
          customHeaderSchemeId: selectedConfig.customHeaderSchemeId,
          configJson: selectedConfig.configJson.trim() || undefined,
        });
        if (modelRequestIdRef.current !== requestId) return;
        setModelOptions(available);
        setLoadedModelsFor(cacheKey);
      } catch (error) {
        if (modelRequestIdRef.current !== requestId) return;
        setModelOptionsError(
          error instanceof Error
            ? error.message
            : t("chat.loadModelsError", {
                defaultValue: "Failed to load models",
              }),
        );
        setLoadedModelsFor(null);
      } finally {
        if (modelRequestIdRef.current === requestId) {
          setIsLoadingModelOptions(false);
        }
      }
    },
    [isLoadingModelOptions, loadedModelsFor, selectedConfig, t],
  );

  const handleApiProfileChange = useCallback(
    (profileName: string): void => {
      setSelectedApiProfile(profileName);
      setBasicModelOverride("");
      setAdvancedModelOverride("");
      setThinkingStrength("");
      resetModelOptions();
    },
    [resetModelOptions],
  );

  /** 可视化调度表单 → 当前 cron 表达式。 */
  const cronExpression = useMemo((): string => {
    let form: CronForm;
    switch (cronFrequency) {
      case "minutes":
        form = { kind: "minutes", every: Number.parseInt(cronMinuteEvery, 10) };
        break;
      case "hours":
        form = {
          kind: "hours",
          every: Number.parseInt(cronHourEvery, 10),
          minute: Number.parseInt(cronHourMinute, 10),
        };
        break;
      case "week":
        form = {
          kind: "week",
          weekdays: cronWeekdays,
          hour: Number.parseInt(cronHour, 10),
          minute: Number.parseInt(cronMinute, 10),
        };
        break;
      case "month":
        form = {
          kind: "month",
          day: Number.parseInt(cronMonthDay, 10),
          hour: Number.parseInt(cronHour, 10),
          minute: Number.parseInt(cronMinute, 10),
        };
        break;
      case "custom":
        form = { kind: "custom", expression: cronCustom };
        break;
      case "day":
      default:
        form = {
          kind: "day",
          hour: Number.parseInt(cronHour, 10),
          minute: Number.parseInt(cronMinute, 10),
        };
        break;
    }
    return cronFromForm(form);
  }, [
    cronCustom,
    cronFrequency,
    cronHour,
    cronHourEvery,
    cronHourMinute,
    cronMinute,
    cronMinuteEvery,
    cronMonthDay,
    cronWeekdays,
  ]);

  /** cron 校验结果与接下来 3 次运行时间。 */
  const cronPreview = useMemo(() => {
    if (taskType !== "recurring") return null;
    if (!cronExpression) {
      return {
        error: t("scheduledTask.cronEmpty", {
          defaultValue: "Enter a cron expression",
        }),
        runs: [] as number[],
      };
    }
    const parsed = parseCron(cronExpression);
    if (!parsed.ok) {
      return {
        error: t("scheduledTask.cronInvalid", {
          values: { reason: parsed.error },
          defaultValue: `Invalid cron expression: ${parsed.error}`,
        }),
        runs: [] as number[],
      };
    }
    return {
      error: null,
      runs: upcomingCronRuns(parsed.spec, Date.now(), 3),
    };
  }, [cronExpression, taskType, t]);

  /** 周选择器的短名称（index 0 = 周日）。 */
  const weekdayLabels = useMemo(() => {
    const formatter = new Intl.DateTimeFormat(locale, { weekday: "short" });
    return Array.from({ length: 7 }, (_, index) =>
      formatter.format(new Date(2023, 0, 1 + index)),
    );
  }, [locale]);

  const toggleCronWeekday = useCallback((day: number): void => {
    setCronWeekdays((current) => {
      if (!current.includes(day)) {
        return [...current, day].sort((a, b) => a - b);
      }
      return current.length > 1
        ? current.filter((value) => value !== day)
        : current;
    });
  }, []);

  const buildSchedule = useCallback((): ScheduledTaskSchedule => {
    const wake = wakeWhenClosed ? { wakeWhenClosed: true } : {};
    if (taskType === "once") {
      const timestamp = Date.parse(`${executeAtLocal}:00`);
      return {
        type: "once",
        executeAt: Number.isNaN(timestamp)
          ? executeAtLocal
          : new Date(timestamp).toISOString(),
        ...wake,
      };
    }

    return {
      type: "recurring",
      mode: "cron",
      cron: cronExpression,
      ...wake,
    };
  }, [cronExpression, executeAtLocal, taskType, wakeWhenClosed]);

  /** 调度时间（时 / 分）选择行。 */
  const renderScheduleTime = (): React.JSX.Element => (
    <div className="scheduled-tasks-field-row">
      <label className="scheduled-tasks-field">
        <span>{t("scheduledTask.dailyHour", { defaultValue: "Hour" })}</span>
        <CustomSelect
          onChange={setCronHour}
          options={HOUR_OPTIONS}
          value={cronHour}
        />
      </label>
      <label className="scheduled-tasks-field">
        <span>
          {t("scheduledTask.dailyMinute", { defaultValue: "Minute" })}
        </span>
        <CustomSelect
          onChange={setCronMinute}
          options={MINUTE_OPTIONS}
          value={cronMinute}
        />
      </label>
    </div>
  );

  /** 工作流草稿校验：空节点/空提示词/成环交给 Rust 拓扑校验，返回错误文案。 */
  const validateWorkflowDraft = useCallback(
    async (workflow: ScheduledTaskWorkflow): Promise<string | null> => {
      if (workflow.nodes.length === 0) {
        return t("scheduledTask.workflow.errorNoNodes", {
          defaultValue: "Add at least one node to the workflow",
        });
      }
      const emptyNode = workflow.nodes.find((node) => !node.prompt.trim());
      if (emptyNode) {
        return t("scheduledTask.workflow.errorEmptyPrompt", {
          values: { name: emptyNode.label },
          defaultValue: `Node "${emptyNode.label}" has an empty prompt`,
        });
      }
      try {
        const result = await window.snow.validateWorkflowGraph(
          JSON.stringify(
            workflow.nodes.map((node) => ({
              id: node.id,
              name: node.label,
              label: node.label,
              prompt: node.prompt,
            })),
          ),
          JSON.stringify(
            workflow.edges.map((edge) => ({
              source: edge.source,
              target: edge.target,
            })),
          ),
        );
        if (result.errors.length > 0) {
          return t("scheduledTask.workflow.errorInvalid", {
            values: { reason: result.errors[0] },
            defaultValue: `Invalid workflow: ${result.errors[0]}`,
          });
        }
      } catch {
        // 校验桥不可用时交给 store 的基础校验
      }
      return null;
    },
    [t],
  );

  const handleSubmit = useCallback(async (): Promise<void> => {
    setFormError(null);
    if (taskScope === "project" && !directoryId) {
      setFormError(
        t("scheduledTask.scopeProjectDisabled", {
          defaultValue: "No active project",
        }),
      );
      return;
    }

    const trimmedName = name.trim();
    const trimmedPrompt = prompt.trim();
    const isWorkflow = runMode === "workflow";
    if (!trimmedName) {
      setFormError(
        t("scheduledTask.errorNameRequired", {
          defaultValue: "Name is required",
        }),
      );
      return;
    }
    if (!isWorkflow && !trimmedPrompt) {
      setFormError(
        t("scheduledTask.errorPromptRequired", {
          defaultValue: "Prompt is required",
        }),
      );
      return;
    }
    if (isWorkflow) {
      const workflowError = await validateWorkflowDraft(workflowDraft);
      if (workflowError) {
        setFormError(workflowError);
        return;
      }
    }

    const schedule = buildSchedule();
    if (schedule.type === "recurring" && cronPreview?.error) {
      setFormError(cronPreview.error);
      return;
    }
    try {
      validateSchedule(schedule);
    } catch {
      setFormError(
        t("scheduledTask.errorInvalidSchedule", {
          defaultValue: "Invalid schedule",
        }),
      );
      return;
    }

    const trimmedPreScript = preScript.trim();
    const timeoutValue = Number.parseFloat(preScriptTimeout);
    if (trimmedPreScript && !Number.isFinite(timeoutValue)) {
      setFormError(
        t("scheduledTask.errorInvalidTimeout", {
          defaultValue: "Pre-script timeout must be a number",
        }),
      );
      return;
    }
    const runConfig = {
      apiProfile: selectedApiProfile || undefined,
      basicModel: basicModelOverride.trim() || undefined,
      model: advancedModelOverride.trim() || undefined,
      thinkingStrength: thinkingStrength || undefined,
      preScript: trimmedPreScript || undefined,
      preScriptTimeoutMs: trimmedPreScript
        ? Math.round(timeoutValue * 1000)
        : undefined,
      runOnScriptError: trimmedPreScript ? runOnScriptError : undefined,
    };
    const isEdit = panelMode === "edit" && editingTaskId !== null;
    setIsCreating(true);
    try {
      if (isEdit) {
        const editingTask = tasks.find((task) => task.id === editingTaskId);
        const updated = updateTask(editingTaskId, {
          name: trimmedName,
          prompt: isWorkflow ? undefined : trimmedPrompt,
          workflow: isWorkflow ? workflowDraft : null,
          schedule,
          directoryId:
            taskScope === "global"
              ? ""
              : editingTask?.directoryId || directoryId,
          ...runConfig,
        });
        if (!updated) {
          throw new Error("task not found");
        }
        setEditingTaskId(null);
        setSelectedTaskId(updated.id);
      } else {
        const created = createTask({
          name: trimmedName,
          prompt: isWorkflow ? "" : trimmedPrompt,
          workflow: isWorkflow ? workflowDraft : undefined,
          schedule,
          ...(taskScope === "global" ? { directoryId: "" } : {}),
          ...runConfig,
        });
        setSelectedTaskId(created.id);
      }
      setFilter("all");
      setPanelMode("details");
      resetFormDraft();
    } catch (error) {
      setFormError(
        isEdit
          ? t("scheduledTask.errorSaveFailed", {
              defaultValue: "Failed to save changes",
            })
          : t("scheduledTask.errorCreateFailed", {
              defaultValue: "Failed to create task",
            }),
      );
    } finally {
      setIsCreating(false);
    }
  }, [
    advancedModelOverride,
    basicModelOverride,
    buildSchedule,
    createTask,
    cronPreview,
    directoryId,
    editingTaskId,
    name,
    panelMode,
    preScript,
    preScriptTimeout,
    prompt,
    resetFormDraft,
    runMode,
    runOnScriptError,
    selectedApiProfile,
    taskScope,
    tasks,
    thinkingStrength,
    t,
    updateTask,
    validateWorkflowDraft,
    workflowDraft,
  ]);

  const openCreatePanel = useCallback((): void => {
    resetFormDraft();
    setEditingTaskId(null);
    setPanelMode("create");
  }, [resetFormDraft]);

  const closeCreatePanel = useCallback((): void => {
    setFormError(null);
    const selectedIsVisible = visibleTasks.some(
      (task) => task.id === selectedTaskId,
    );
    if (!selectedIsVisible) {
      setSelectedTaskId(visibleTasks[0]?.id ?? null);
    }
    setPanelMode("details");
  }, [selectedTaskId, visibleTasks]);

  useEscapeClose(() => {
    if (isAiTransitioning) {
      return;
    }
    if (workflowCanvasRef.current?.closeOverlay()) {
      return;
    }
    if (deleteTargetId !== null) {
      setDeleteTargetId(null);
      return;
    }
    if (clearOpen) {
      setClearOpen(false);
      return;
    }
    if (clearGlobalOpen) {
      setClearGlobalOpen(false);
      return;
    }
    if (isThinkingMenuOpen) {
      setIsThinkingMenuOpen(false);
      return;
    }
    if (activeTab === "ai") {
      onClose();
      return;
    }
    if (panelMode === "edit") {
      cancelEditTask();
      return;
    }
    if (panelMode === "create" && tasks.length > 0) {
      closeCreatePanel();
      return;
    }
    onClose();
  });

  const confirmDelete = useCallback((): void => {
    const targetId = deleteTargetId;
    setDeleteTargetId(null);
    if (!targetId) return;

    const targetIndex = visibleTasks.findIndex((task) => task.id === targetId);
    const remainingTasks = tasks.filter((task) => task.id !== targetId);
    const remainingVisibleTasks = getTasksForFilter(remainingTasks, filter);
    removeTask(targetId);

    if (selectedTaskId !== targetId) return;
    if (remainingVisibleTasks.length === 0) {
      setSelectedTaskId(null);
      setPanelMode("create");
      return;
    }

    const nextIndex = Math.min(
      Math.max(targetIndex, 0),
      remainingVisibleTasks.length - 1,
    );
    setSelectedTaskId(remainingVisibleTasks[nextIndex].id);
    setPanelMode("details");
  }, [deleteTargetId, filter, removeTask, selectedTaskId, tasks, visibleTasks]);

  const reconcileAfterScopeClear = useCallback(
    (remainingTasks: ScheduledTaskRecord[]): void => {
      const remainingVisibleTasks = getTasksForFilter(remainingTasks, filter);
      const selectedStillVisible = remainingVisibleTasks.some(
        (task) => task.id === selectedTaskId,
      );
      if (!selectedStillVisible) {
        setSelectedTaskId(remainingVisibleTasks[0]?.id ?? null);
      }
      if (remainingVisibleTasks.length === 0) {
        setPanelMode("create");
      }
    },
    [filter, selectedTaskId],
  );

  const confirmClear = useCallback((): void => {
    setClearOpen(false);
    const remainingTasks = tasks.filter(
      (task) => task.directoryId !== directoryId,
    );
    reconcileAfterScopeClear(remainingTasks);
    clearTasks();
  }, [clearTasks, directoryId, reconcileAfterScopeClear, tasks]);

  const confirmClearGlobal = useCallback((): void => {
    setClearGlobalOpen(false);
    const remainingTasks = tasks.filter((task) => task.directoryId !== "");
    reconcileAfterScopeClear(remainingTasks);
    clearGlobalTasks();
  }, [clearGlobalTasks, reconcileAfterScopeClear, tasks]);

  const resolveApiProfileName = useCallback(
    (profileName: string): string => {
      const config = apiConfigs.find(
        (candidate) => candidate.profileName === profileName,
      );
      return config?.displayName?.trim() || config?.profileName || profileName;
    },
    [apiConfigs],
  );

  const renderHistoryEntry = (
    run: ScheduledTaskRunRecord,
    index: number,
  ): React.JSX.Element => {
    const runStatusLabel = t(
      run.status === "completed"
        ? "scheduledTask.runCompleted"
        : run.status === "error"
          ? "scheduledTask.runFailed"
          : "scheduledTask.runRunning",
      { defaultValue: run.status },
    );
    const runTime =
      formatAbsoluteTime(run.runAt, locale) ??
      t("scheduledTask.invalidSchedule", { defaultValue: "Invalid" });

    return (
      <li
        className={`scheduled-task-history-item ${run.status}`}
        key={`${run.runAt}-${index}`}
      >
        <span className="scheduled-task-history-dot" aria-hidden="true" />
        <div className="scheduled-task-history-content">
          <div className="scheduled-task-history-primary">
            <time className="scheduled-task-history-time">{runTime}</time>
            <span className="scheduled-task-history-status">
              {runStatusLabel}
            </span>
            {run.durationMs != null && (
              <span className="scheduled-task-history-duration">
                {formatDuration(run.durationMs, locale)}
              </span>
            )}
          </div>
          {run.error && (
            <div className="scheduled-task-history-error">{run.error}</div>
          )}
        </div>
      </li>
    );
  };

  const renderTaskItem = (task: ScheduledTaskRecord): React.JSX.Element => {
    const statusKey = getTaskStatusKey(task);
    const statusLabel = t(`scheduledTask.status_${statusKey}`, {
      defaultValue: statusKey,
    });
    const isSelected = task.id === selectedTaskId;
    const scopeLabel = task.directoryId
      ? t("scheduledTask.scopeProject", { defaultValue: "Current project" })
      : t("scheduledTask.scopeGlobal", { defaultValue: "Global" });
    const scheduleLabel = formatSchedule(task.schedule, t, locale);
    const nextRunLabel = task.nextRunAt
      ? (formatRelativeTime(task.nextRunAt, locale) ??
        t("scheduledTask.invalidSchedule", { defaultValue: "Invalid" }))
      : t("scheduledTask.noNextRun", { defaultValue: "No upcoming run" });
    const absoluteNextRun = task.nextRunAt
      ? (formatAbsoluteTime(task.nextRunAt, locale) ?? nextRunLabel)
      : nextRunLabel;

    return (
      <div className="scheduled-task-list-row" key={task.id} role="listitem">
        <button
          aria-label={t("scheduledTask.selectTask", {
            values: { name: task.name },
            defaultValue: `Select task: ${task.name}`,
          })}
          aria-pressed={isSelected}
          className={`scheduled-task-item${isSelected ? " selected" : ""}${
            task.status === "running" ? " is-running" : ""
          }`}
          onClick={() => {
            if (panelMode === "edit") {
              setEditingTaskId(null);
              resetFormDraft();
            }
            setSelectedTaskId(task.id);
            setPanelMode("details");
          }}
          type="button"
        >
          <span className="scheduled-task-item-header">
            <span className="scheduled-task-item-name">{task.name}</span>
            <span className={`scheduled-task-item-status-badge ${statusKey}`}>
              {statusLabel}
            </span>
          </span>
          <div className="scheduled-task-item-prompt">
            {previewPrompt(task.prompt)}
          </div>
          {task.preScript && (
            <div className="scheduled-task-item-script" title={task.preScript}>
              <FileCode2 size={12} strokeWidth={1.8} />
              {previewPrompt(task.preScript)}
            </div>
          )}
          <span className="scheduled-task-item-meta">
            <span className="scheduled-task-item-scope">
              {task.directoryId ? (
                <FolderKanban size={12} strokeWidth={1.8} />
              ) : (
                <Globe size={12} strokeWidth={1.8} />
              )}
              {scopeLabel}
            </span>
            <span
              className="scheduled-task-item-schedule"
              title={scheduleLabel}
            >
              {task.schedule.type === "once" ? (
                <CalendarClock size={12} strokeWidth={1.8} />
              ) : task.schedule.mode === "daily" ? (
                <Clock size={12} strokeWidth={1.8} />
              ) : (
                <Repeat size={12} strokeWidth={1.8} />
              )}
              {scheduleLabel}
            </span>
          </span>
          <span className="scheduled-task-item-next" title={absoluteNextRun}>
            <Zap size={12} strokeWidth={1.8} />
            <span>{t("scheduledTask.nextRun", { defaultValue: "Next" })}:</span>
            {nextRunLabel}
          </span>
          {(task.lastRunAt ||
            task.runCount > 0 ||
            task.lastError ||
            task.skipCount > 0) && (
            <span className="scheduled-task-item-meta sub">
              {task.lastRunAt && (
                <span className="scheduled-task-item-last">
                  {t("scheduledTask.lastRun")}:{" "}
                  {formatRelativeTime(task.lastRunAt, locale) ?? task.lastRunAt}
                </span>
              )}
              {task.runCount > 0 && (
                <span className="scheduled-task-item-runs">
                  {t("scheduledTask.runCount", {
                    values: { count: task.runCount },
                    defaultValue: `${task.runCount} runs`,
                  })}
                </span>
              )}
              {task.skipCount > 0 && (
                <span
                  className="scheduled-task-item-skipped"
                  title={task.lastSkipReason}
                >
                  <SkipForward size={12} strokeWidth={1.8} />
                  {t("scheduledTask.skipCount", {
                    values: { count: task.skipCount },
                    defaultValue: `${task.skipCount} skipped`,
                  })}
                  {task.lastSkipReason
                    ? ` · ${previewPrompt(task.lastSkipReason)}`
                    : ""}
                </span>
              )}
              {task.lastError && (
                <span
                  className="scheduled-task-item-error"
                  title={task.lastError}
                >
                  <AlertCircle size={12} strokeWidth={1.8} />
                  {task.lastError}
                </span>
              )}
            </span>
          )}
        </button>
      </div>
    );
  };

  const renderDetails = (): React.JSX.Element => {
    if (!selectedTask) {
      return (
        <div className="scheduled-task-details-empty">
          <Clock size={30} strokeWidth={1.4} />
          <span>
            {t("scheduledTask.detailsEmpty", {
              defaultValue: "Select a task to view its details.",
            })}
          </span>
        </div>
      );
    }

    const statusKey = getTaskStatusKey(selectedTask);
    const statusLabel = t(`scheduledTask.status_${statusKey}`, {
      defaultValue: statusKey,
    });
    const scopeLabel = selectedTask.directoryId
      ? t("scheduledTask.scopeProject", { defaultValue: "Current project" })
      : t("scheduledTask.scopeGlobal", { defaultValue: "Global" });
    const typeLabel =
      selectedTask.schedule.type === "once"
        ? t("scheduledTask.typeOnce", { defaultValue: "Once" })
        : t("scheduledTask.typeRecurring", { defaultValue: "Recurring" });
    const scheduleLabel = formatSchedule(selectedTask.schedule, t, locale);
    const invalidTimeLabel = t("scheduledTask.invalidSchedule", {
      defaultValue: "Invalid",
    });
    const createdAtLabel =
      formatAbsoluteTime(selectedTask.createdAt, locale) ?? invalidTimeLabel;
    const nextRunLabel = selectedTask.nextRunAt
      ? (formatAbsoluteTime(selectedTask.nextRunAt, locale) ?? invalidTimeLabel)
      : t("scheduledTask.noNextRun", { defaultValue: "No upcoming run" });
    const lastRunLabel = selectedTask.lastRunAt
      ? (formatAbsoluteTime(selectedTask.lastRunAt, locale) ?? invalidTimeLabel)
      : t("scheduledTask.neverRun", { defaultValue: "Never run" });
    const apiProfileLabel = selectedTask.apiProfile
      ? resolveApiProfileName(selectedTask.apiProfile)
      : t("scheduledTask.inheritActiveProfile", {
          defaultValue: "Follow the currently active API config",
        });
    const inheritedProfileLabel = t("scheduledTask.inheritApiProfile", {
      defaultValue: "Follow the API config",
    });
    const thinkingLabel = selectedTask.thinkingStrength
      ? findThinkingOptionLabel(selectedTask.thinkingStrength)
      : inheritedProfileLabel;
    const history = selectedTask.history ?? [];

    return (
      <article className="scheduled-task-details">
        <header className="scheduled-task-details-header">
          <div className="scheduled-task-details-heading">
            <span className="scheduled-task-details-eyebrow">
              {t("scheduledTask.taskDetails", { defaultValue: "Task details" })}
            </span>
            <div className="scheduled-task-details-title-row">
              <h2>{selectedTask.name}</h2>
              <span className={`scheduled-task-item-status-badge ${statusKey}`}>
                {statusLabel}
              </span>
            </div>
          </div>
          <div className="scheduled-task-details-actions">
            <button
              aria-label={t("scheduledTask.runNow", {
                defaultValue: "Run now",
              })}
              className="scheduled-task-action-btn primary"
              disabled={
                selectedTask.status === "running" ||
                selectedTask.status === "completed"
              }
              onClick={() => void runTaskNow(selectedTask.id)}
              title={t("scheduledTask.runNow", { defaultValue: "Run now" })}
              type="button"
            >
              {selectedTask.status === "running" ? (
                <Loader2 className="spin" size={14} strokeWidth={2} />
              ) : (
                <RotateCw size={14} strokeWidth={1.8} />
              )}
              {t("scheduledTask.runNow", { defaultValue: "Run now" })}
            </button>
            {selectedTask.schedule.type === "recurring" && (
              <button
                aria-label={
                  selectedTask.paused
                    ? t("scheduledTask.resume", { defaultValue: "Resume" })
                    : t("scheduledTask.pause", { defaultValue: "Pause" })
                }
                aria-pressed={selectedTask.paused}
                className="scheduled-task-action-btn"
                disabled={selectedTask.status === "running"}
                onClick={() => togglePauseTask(selectedTask.id)}
                type="button"
              >
                {selectedTask.paused ? (
                  <Play size={14} strokeWidth={1.8} />
                ) : (
                  <Pause size={14} strokeWidth={1.8} />
                )}
                {selectedTask.paused
                  ? t("scheduledTask.resume", { defaultValue: "Resume" })
                  : t("scheduledTask.pause", { defaultValue: "Pause" })}
              </button>
            )}
            <button
              aria-label={t("scheduledTask.editTask", {
                defaultValue: "Edit task",
              })}
              className="scheduled-task-action-btn"
              onClick={() => startEditTask(selectedTask)}
              type="button"
            >
              <Pencil size={14} strokeWidth={1.8} />
              {t("scheduledTask.editConfig", { defaultValue: "Edit" })}
            </button>
            <button
              aria-label={t("scheduledTask.delete", {
                defaultValue: "Delete",
              })}
              className="scheduled-task-action-btn danger"
              onClick={() => setDeleteTargetId(selectedTask.id)}
              type="button"
            >
              <Trash2 size={14} strokeWidth={1.8} />
              {t("scheduledTask.delete", { defaultValue: "Delete" })}
            </button>
          </div>
        </header>

        <div className="scheduled-task-details-scroll">
          <section
            aria-labelledby="scheduled-task-overview-title"
            className="scheduled-task-details-section"
          >
            <h3 id="scheduled-task-overview-title">
              {t("scheduledTask.overviewTitle", { defaultValue: "Overview" })}
            </h3>
            <dl className="scheduled-task-details-grid">
              <div>
                <dt>{t("scheduledTask.scope", { defaultValue: "Scope" })}</dt>
                <dd>{scopeLabel}</dd>
              </div>
              <div>
                <dt>
                  {t("scheduledTask.taskType", { defaultValue: "Task type" })}
                </dt>
                <dd>
                  {typeLabel} · {scheduleLabel}
                </dd>
              </div>
              <div>
                <dt>
                  {t("scheduledTask.createdAt", { defaultValue: "Created" })}
                </dt>
                <dd>{createdAtLabel}</dd>
              </div>
              <div>
                <dt>{t("scheduledTask.nextRun", { defaultValue: "Next" })}</dt>
                <dd>{nextRunLabel}</dd>
              </div>
              <div>
                <dt>{t("scheduledTask.lastRun", { defaultValue: "Last" })}</dt>
                <dd>{lastRunLabel}</dd>
              </div>
              <div>
                <dt>
                  {t("scheduledTask.historyTitle", {
                    defaultValue: "Run history",
                  })}
                </dt>
                <dd>
                  {t("scheduledTask.runCount", {
                    values: { count: selectedTask.runCount },
                    defaultValue: `${selectedTask.runCount} runs`,
                  })}
                </dd>
              </div>
            </dl>
            <label className="toggle-switch scheduled-tasks-switch-field scheduled-tasks-wake-toggle">
              <input
                checked={isWakeWhenClosed(selectedTask)}
                disabled={selectedTask.status === "completed"}
                onChange={(event) =>
                  setTaskWakeWhenClosed(selectedTask.id, event.target.checked)
                }
                type="checkbox"
              />
              <span className="toggle-slider" />
              <span>
                {t("scheduledTask.wakeWhenClosed", {
                  defaultValue: "Run even when the app is closed",
                })}
              </span>
            </label>
          </section>

          <section
            aria-labelledby="scheduled-task-run-config-title"
            className="scheduled-task-details-section"
          >
            <div className="scheduled-task-section-heading">
              <h3 id="scheduled-task-run-config-title">
                {t("scheduledTask.runConfigTitle", {
                  defaultValue: "Run configuration",
                })}
              </h3>
              <button
                aria-label={t("scheduledTask.editTask", {
                  defaultValue: "Edit task",
                })}
                className="scheduled-task-edit-btn"
                onClick={() => startEditTask(selectedTask)}
                type="button"
              >
                <Pencil size={13} strokeWidth={1.8} />
                {t("scheduledTask.editConfig", { defaultValue: "Edit" })}
              </button>
            </div>
            <dl className="scheduled-task-config-grid">
              <div>
                <dt>
                  {t("scheduledTask.apiProfile", {
                    defaultValue: "API config",
                  })}
                </dt>
                <dd className={selectedTask.apiProfile ? "" : " inherited"}>
                  {apiProfileLabel}
                </dd>
              </div>
              <div>
                <dt>
                  {t("scheduledTask.basicModel", {
                    defaultValue: "Basic model",
                  })}
                </dt>
                <dd className={selectedTask.basicModel ? "" : " inherited"}>
                  {selectedTask.basicModel || inheritedProfileLabel}
                </dd>
              </div>
              <div>
                <dt>
                  {t("scheduledTask.advancedModel", {
                    defaultValue: "Advanced model",
                  })}
                </dt>
                <dd className={selectedTask.model ? "" : " inherited"}>
                  {selectedTask.model || inheritedProfileLabel}
                </dd>
              </div>
              <div>
                <dt>
                  {t("scheduledTask.thinkingStrength", {
                    defaultValue: "Thinking strength",
                  })}
                </dt>
                <dd
                  className={selectedTask.thinkingStrength ? "" : " inherited"}
                >
                  {thinkingLabel}
                </dd>
              </div>
            </dl>
          </section>

          {selectedTask.workflow && (
            <section
              aria-labelledby="scheduled-task-workflow-title"
              className="scheduled-task-details-section"
            >
              <div className="scheduled-task-section-heading">
                <h3 id="scheduled-task-workflow-title">
                  {t("scheduledTask.workflow.title", {
                    defaultValue: "Workflow",
                  })}
                  <ApiSettingsHintIcon
                    hint={t("scheduledTask.workflow.detailsHint", {
                      defaultValue:
                        "Click a node that has run to open its conversation.",
                    })}
                  />
                  <span className="st-workflow-context-badge">
                    {t(
                      `scheduledTask.workflow.context.${selectedTask.workflow.contextMode}`,
                      { defaultValue: selectedTask.workflow.contextMode },
                    )}
                  </span>
                </h3>
                {hasActiveWorkflowRun(selectedTask) && (
                  <button
                    className="scheduled-task-edit-btn"
                    onClick={() => cancelWorkflowRun(selectedTask.id)}
                    type="button"
                  >
                    <Square size={12} strokeWidth={1.8} />
                    {t("scheduledTask.workflow.stopRun", {
                      defaultValue: "Stop workflow",
                    })}
                  </button>
                )}
              </div>
              {selectedTask.workflowRun?.error &&
                !hasActiveWorkflowRun(selectedTask) && (
                  <div className="scheduled-tasks-warning">
                    <AlertCircle size={13} strokeWidth={1.8} />
                    <span>{selectedTask.workflowRun.error}</span>
                  </div>
                )}
              <ScheduledTaskWorkflowCanvas
                apiConfigs={apiConfigs}
                key={selectedTask.id}
                onOpenConversation={(conversationId) => {
                  void openWorkflowNodeConversation(conversationId);
                }}
                readOnly
                run={selectedTask.workflowRun}
                value={selectedTask.workflow}
              />
              <AutoDismissNotice
                durationMs={3000}
                message={
                  nodeConversationMissing
                    ? t("scheduledTask.workflow.conversationDeleted", {
                        defaultValue:
                          "This node's conversation has been deleted or archived.",
                      })
                    : ""
                }
                onDismiss={dismissNodeConversationMissing}
                tone="warning"
              />
            </section>
          )}

          <section
            aria-labelledby="scheduled-task-prompt-title"
            className="scheduled-task-details-section"
            style={
              selectedTask.workflow && !selectedTask.preScript
                ? { display: "none" }
                : undefined
            }
          >
            <div
              className="scheduled-task-section-heading"
              style={selectedTask.workflow ? { display: "none" } : undefined}
            >
              <h3 id="scheduled-task-prompt-title">
                {t("scheduledTask.promptTitle", { defaultValue: "Prompt" })}
              </h3>
              <button
                aria-label={t("scheduledTask.copyPrompt", {
                  defaultValue: "Copy prompt",
                })}
                className="scheduled-task-copy-btn"
                onClick={() =>
                  handleCopyPrompt(selectedTask.id, selectedTask.prompt)
                }
                type="button"
              >
                {copiedPromptId === selectedTask.id ? (
                  <Check size={13} strokeWidth={2} />
                ) : (
                  <Copy size={13} strokeWidth={1.8} />
                )}
                {t("scheduledTask.copyPrompt", {
                  defaultValue: "Copy prompt",
                })}
              </button>
            </div>
            <div
              aria-label={t("scheduledTask.promptTitle", {
                defaultValue: "Prompt",
              })}
              className="scheduled-task-prompt-content"
              style={selectedTask.workflow ? { display: "none" } : undefined}
              tabIndex={0}
            >
              {selectedTask.prompt}
            </div>
            {selectedTask.preScript && (
              <div className="scheduled-task-details-pre-script">
                <span className="scheduled-task-details-eyebrow">
                  {t("scheduledTask.preScriptCommand", {
                    defaultValue: "Shell command",
                  })}
                  <ApiSettingsHintIcon
                    hint={t("scheduledTask.preScriptHint", {
                      defaultValue:
                        'Exit 0 = run AI, exit 1 = skip. Or print a JSON line: {"run":false,"reason":"...","output":"..."} — "output" fills the {{SCRIPT_OUTPUT}} placeholder in the prompt.',
                    })}
                  />
                </span>
                <div
                  aria-label={t("scheduledTask.preScriptCommand", {
                    defaultValue: "Shell command",
                  })}
                  className="scheduled-task-prompt-content"
                  tabIndex={0}
                >
                  {selectedTask.preScript}
                </div>
                {selectedTask.runOnScriptError && (
                  <div className="scheduled-tasks-warning">
                    <AlertCircle size={13} strokeWidth={1.8} />
                    <span>
                      {t("scheduledTask.runOnScriptError", {
                        defaultValue: "Run AI even if the script fails",
                      })}
                    </span>
                  </div>
                )}
              </div>
            )}
          </section>

          <section
            aria-labelledby="scheduled-task-history-title"
            className="scheduled-task-details-section"
          >
            <h3 id="scheduled-task-history-title">
              {t("scheduledTask.historyTitle", {
                defaultValue: "Run history",
              })}
            </h3>
            {history.length === 0 ? (
              <div className="scheduled-task-history-empty">
                {t("scheduledTask.noRunHistory", {
                  defaultValue: "No run history yet",
                })}
              </div>
            ) : (
              <ol className="scheduled-task-history-list">
                {[...history]
                  .reverse()
                  .map((run, index) => renderHistoryEntry(run, index))}
              </ol>
            )}
          </section>
        </div>
      </article>
    );
  };

  const activeConfigName = activeConfig
    ? activeConfig.displayName?.trim() || activeConfig.profileName
    : null;
  const basicModelPlaceholder = selectedConfig?.basicModel?.trim()
    ? t("scheduledTask.defaultWithValue", {
        values: { value: selectedConfig.basicModel.trim() },
        defaultValue: `Default (${selectedConfig.basicModel.trim()})`,
      })
    : t("scheduledTask.inheritApiProfile", {
        defaultValue: "Follow the API config",
      });
  const advancedModelPlaceholder = selectedConfig?.advancedModel?.trim()
    ? t("scheduledTask.defaultWithValue", {
        values: { value: selectedConfig.advancedModel.trim() },
        defaultValue: `Default (${selectedConfig.advancedModel.trim()})`,
      })
    : t("scheduledTask.inheritApiProfile", {
        defaultValue: "Follow the API config",
      });

  /** 运行方式切换（表单最前，先选再填）。 */
  const renderRunModeSwitch = (): React.JSX.Element => (
    <div className="scheduled-tasks-field">
      <span>
        {t("scheduledTask.workflow.runMode", { defaultValue: "Run mode" })}
      </span>
      <div className="segmented-tabs" role="group">
        <button
          aria-pressed={runMode === "prompt"}
          className={`segmented-tab${runMode === "prompt" ? " active" : ""}`}
          onClick={() => setRunMode("prompt")}
          type="button"
        >
          <Zap size={13} strokeWidth={1.9} />
          {t("scheduledTask.workflow.modePrompt", {
            defaultValue: "Single prompt",
          })}
        </button>
        <button
          aria-pressed={runMode === "workflow"}
          className={`segmented-tab${runMode === "workflow" ? " active" : ""}`}
          onClick={() => setRunMode("workflow")}
          type="button"
        >
          <Workflow size={13} strokeWidth={1.9} />
          {t("scheduledTask.workflow.modeWorkflow", {
            defaultValue: "Workflow",
          })}
        </button>
      </div>
    </div>
  );

  /** 工作流上下文模式 + 画布（取代提示词）。 */
  const renderWorkflowFields = (): React.JSX.Element => (
    <>
      <div className="scheduled-tasks-field">
        <span>
          {t("scheduledTask.workflow.contextMode", {
            defaultValue: "Context between nodes",
          })}
          <ApiSettingsHintIcon
            hint={t(
              `scheduledTask.workflow.contextHint.${workflowDraft.contextMode}`,
              { defaultValue: "" },
            )}
          />
        </span>
        <div className="segmented-tabs" role="group">
          {CONTEXT_MODE_OPTIONS.map((mode) => (
            <button
              aria-pressed={workflowDraft.contextMode === mode}
              className={`segmented-tab${
                workflowDraft.contextMode === mode ? " active" : ""
              }`}
              key={mode}
              onClick={() =>
                setWorkflowDraft((draft) => ({
                  ...draft,
                  contextMode: mode,
                }))
              }
              type="button"
            >
              {t(`scheduledTask.workflow.context.${mode}`, {
                defaultValue: mode,
              })}
            </button>
          ))}
        </div>
      </div>
      <ScheduledTaskWorkflowCanvas
        apiConfigs={apiConfigs}
        onChange={setWorkflowDraft}
        ref={workflowCanvasRef}
        value={workflowDraft}
      />
    </>
  );

  /** 运行配置表单控件（API 配置下拉 + 基础/高级模型 + 思考强度菜单）。
   *  创建表单与详情视图编辑模式共用；草稿状态与创建表单共享。 */
  const renderRunConfigFields = (): React.JSX.Element => (
    <>
      <label className="scheduled-tasks-field">
        <span>
          {t("scheduledTask.apiProfile", { defaultValue: "API config" })}
        </span>
        <CustomSelect
          onChange={handleApiProfileChange}
          options={[
            {
              value: "",
              label: activeConfigName
                ? t("scheduledTask.defaultWithValue", {
                    values: { value: activeConfigName },
                    defaultValue: `Default (${activeConfigName})`,
                  })
                : t("scheduledTask.optionDefault", {
                    defaultValue: "Default",
                  }),
            },
            ...apiConfigs.map((config) => ({
              value: config.profileName,
              label: `${config.displayName.trim() || config.profileName}${
                config.isActive
                  ? ` (${t("scheduledTask.activeTag", {
                      defaultValue: "active",
                    })})`
                  : ""
              }`,
            })),
          ]}
          value={selectedApiProfile}
        />
      </label>

      <div className="scheduled-tasks-field-row scheduled-tasks-model-row">
        <ApiModelCombobox
          disabled={false}
          error={modelOptionsError}
          hasLoaded={loadedModelsFor === selectedConfig?.profileName}
          isLoading={isLoadingModelOptions}
          label={t("scheduledTask.basicModel", {
            defaultValue: "Basic model",
          })}
          loadingText={t("settings.loadingModels", {
            defaultValue: "Loading models...",
          })}
          models={modelOptions}
          noModelsText={t("chat.noModelsFound", {
            defaultValue: "No models found",
          })}
          onChange={setBasicModelOverride}
          onRequestModels={() => void loadModelOptions()}
          onRetry={() => void loadModelOptions(true)}
          placeholder={basicModelPlaceholder}
          retryText={t("common.retry", { defaultValue: "Retry" })}
          value={basicModelOverride}
        />
        <ApiModelCombobox
          disabled={false}
          error={modelOptionsError}
          hasLoaded={loadedModelsFor === selectedConfig?.profileName}
          isLoading={isLoadingModelOptions}
          label={t("scheduledTask.advancedModel", {
            defaultValue: "Advanced model",
          })}
          loadingText={t("settings.loadingModels", {
            defaultValue: "Loading models...",
          })}
          models={modelOptions}
          noModelsText={t("chat.noModelsFound", {
            defaultValue: "No models found",
          })}
          onChange={setAdvancedModelOverride}
          onRequestModels={() => void loadModelOptions()}
          onRetry={() => void loadModelOptions(true)}
          placeholder={advancedModelPlaceholder}
          retryText={t("common.retry", { defaultValue: "Retry" })}
          value={advancedModelOverride}
        />
      </div>

      <label className="scheduled-tasks-field">
        <span>
          {t("scheduledTask.thinkingStrength", {
            defaultValue: "Thinking strength",
          })}
        </span>
        <div className="thinking-menu-wrap" ref={thinkingMenuRef}>
          <button
            aria-expanded={isThinkingMenuOpen}
            className="thinking-menu-trigger"
            onClick={() => setIsThinkingMenuOpen((value) => !value)}
            type="button"
          >
            <span>
              {thinkingStrength
                ? findThinkingOptionLabel(thinkingStrength)
                : inheritThinkingLabel}
            </span>
            <ChevronDown size={14} className="thinking-menu-chevron" />
          </button>
          {isThinkingMenuOpen && (
            <div className="model-dropdown drop-down">
              <ThinkingStrengthMenu
                open={isThinkingMenuOpen}
                value={thinkingStrength}
                options={thinkingOptions}
                inheritLabel={inheritThinkingLabel}
                subtitle={requestMethod}
                onSelect={(value) => setThinkingStrength(value)}
              />
            </div>
          )}
        </div>
      </label>
      <div className="scheduled-tasks-pre-script">
        <button
          className="scheduled-tasks-pre-script-toggle"
          onClick={() => setPreScriptOpen((open) => !open)}
          type="button"
        >
          {preScriptOpen ? (
            <ChevronDown size={13} strokeWidth={1.9} />
          ) : (
            <ChevronRight size={13} strokeWidth={1.9} />
          )}
          <FileCode2 size={13} strokeWidth={1.9} />
          <span>
            {t("scheduledTask.preScript", {
              defaultValue: "Pre-script (optional)",
            })}
          </span>
        </button>
        {preScriptOpen && (
          <div className="scheduled-tasks-pre-script-body">
            <label className="scheduled-tasks-field">
              <span>
                {t("scheduledTask.preScriptCommand", {
                  defaultValue: "Shell command",
                })}
                <ApiSettingsHintIcon
                  hint={t("scheduledTask.preScriptHint", {
                    defaultValue:
                      'Exit 0 = run AI, exit 1 = skip. Or print a JSON line: {"run":false,"reason":"...","output":"..."} — "output" fills the {{SCRIPT_OUTPUT}} placeholder in the prompt.',
                  })}
                />
              </span>
              <textarea
                className="scheduled-tasks-script-textarea"
                onChange={(event) => setPreScript(event.target.value)}
                placeholder={t("scheduledTask.preScriptPlaceholder", {
                  defaultValue: "e.g. git diff --quiet || exit 1",
                })}
                rows={3}
                value={preScript}
              />
            </label>
            <div className="scheduled-tasks-field-row">
              <label className="scheduled-tasks-field">
                <span>
                  {t("scheduledTask.preScriptTimeout", {
                    defaultValue: "Timeout (s)",
                  })}
                </span>
                <input
                  min="1"
                  max="300"
                  onChange={(event) => setPreScriptTimeout(event.target.value)}
                  type="number"
                  value={preScriptTimeout}
                />
              </label>
              <label className="toggle-switch scheduled-tasks-switch-field">
                <input
                  checked={runOnScriptError}
                  onChange={(event) =>
                    setRunOnScriptError(event.target.checked)
                  }
                  type="checkbox"
                />
                <span className="toggle-slider" />
                <span>
                  {t("scheduledTask.runOnScriptError", {
                    defaultValue: "Run AI even if the script fails",
                  })}
                </span>
              </label>
            </div>
          </div>
        )}
      </div>
    </>
  );

  const renderCreateForm = (): React.JSX.Element => {
    const isEdit = panelMode === "edit";
    const closeForm = isEdit ? cancelEditTask : closeCreatePanel;
    return (
      <form
        className="scheduled-tasks-form"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSubmit();
        }}
      >
        <header className="scheduled-tasks-form-header">
          <div className="scheduled-tasks-form-title">
            {isEdit ? (
              <Pencil size={16} strokeWidth={2} />
            ) : (
              <Plus size={16} strokeWidth={2} />
            )}
            <span>
              {isEdit
                ? t("scheduledTask.editTaskTitle", {
                    defaultValue: "Edit scheduled task",
                  })
                : t("scheduledTask.createNew", {
                    defaultValue: "New scheduled task",
                  })}
            </span>
          </div>
          {tasks.length > 0 && (
            <button
              className="scheduled-tasks-back-btn"
              onClick={closeForm}
              type="button"
            >
              {t("scheduledTask.backToDetails", {
                defaultValue: "Back to details",
              })}
            </button>
          )}
        </header>

        <div className="scheduled-tasks-form-scroll">
          <section className="scheduled-tasks-form-section">
            <h3>
              {t("scheduledTask.basicInfoTitle", {
                defaultValue: "Basic information",
              })}
            </h3>
            {renderRunModeSwitch()}
            <label className="scheduled-tasks-field">
              <span>{t("scheduledTask.name", { defaultValue: "Name" })}</span>
              <input
                onChange={(event) => setName(event.target.value)}
                placeholder={t("scheduledTask.namePlaceholder", {
                  defaultValue: "e.g. Daily code review reminder",
                })}
                ref={nameInputRef}
                type="text"
                value={name}
              />
            </label>

            <div
              className="scheduled-tasks-field"
              // 工作流模式隐藏但保持挂载，编辑器内容不丢
              style={runMode === "workflow" ? { display: "none" } : undefined}
            >
              <span>
                {t("scheduledTask.prompt", { defaultValue: "Prompt" })}
              </span>
              <div className="scheduled-tasks-prompt-editor">
                <FileMentionPopup
                  ref={mentionPopupRef}
                  visible={isMentionOpen}
                  query={mentionQuery}
                  onClose={handleCloseMention}
                  onSelect={handleMentionSelect}
                  onSelectBatch={handleMentionSelectBatch}
                  textareaRef={promptInputRef}
                  onNavigateTo={replaceMentionQuery}
                  style={mentionPopupStyle}
                  portal
                />
                <div
                  aria-label={t("scheduledTask.prompt", {
                    defaultValue: "Prompt",
                  })}
                  aria-multiline="true"
                  className="scheduled-tasks-prompt-textarea input-field-editable"
                  contentEditable
                  data-empty="true"
                  data-placeholder={t("scheduledTask.promptPlaceholder", {
                    defaultValue:
                      "Prompt sent to the AI Loop on each run. The task has access to all tools.",
                  })}
                  onClick={handlePromptClick}
                  onDragLeave={handlePromptDragLeave}
                  onDragOver={handlePromptDragOver}
                  onDrop={handlePromptDrop}
                  onInput={handlePromptInput}
                  onKeyDown={handlePromptKeyDown}
                  onPaste={handlePromptPaste}
                  ref={promptInputRef}
                  role="textbox"
                  suppressContentEditableWarning
                />
              </div>
            </div>
            {runMode === "workflow" && renderWorkflowFields()}

            <div className="scheduled-tasks-field">
              <span>{t("scheduledTask.scope", { defaultValue: "Scope" })}</span>
              <div
                aria-label={t("scheduledTask.scope", { defaultValue: "Scope" })}
                className="segmented-tabs"
                role="group"
              >
                <button
                  aria-pressed={taskScope === "project"}
                  className={`segmented-tab${
                    taskScope === "project" ? " active" : ""
                  }`}
                  disabled={!directoryId}
                  onClick={() => setTaskScope("project")}
                  title={
                    !directoryId
                      ? t("scheduledTask.scopeProjectDisabled", {
                          defaultValue: "No active project",
                        })
                      : undefined
                  }
                  type="button"
                >
                  <FolderKanban size={13} strokeWidth={1.9} />
                  {t("scheduledTask.scopeProject", {
                    defaultValue: "Current project",
                  })}
                </button>
                <button
                  aria-pressed={taskScope === "global"}
                  className={`segmented-tab${
                    taskScope === "global" ? " active" : ""
                  }`}
                  onClick={() => setTaskScope("global")}
                  type="button"
                >
                  <Globe size={13} strokeWidth={1.9} />
                  {t("scheduledTask.scopeGlobal", { defaultValue: "Global" })}
                </button>
              </div>
            </div>
          </section>

          <section className="scheduled-tasks-form-section">
            <h3>
              {t("scheduledTask.scheduleSettingsTitle", {
                defaultValue: "Schedule settings",
              })}
            </h3>
            <div className="scheduled-tasks-field">
              <span>
                {t("scheduledTask.taskType", { defaultValue: "Task type" })}
              </span>
              <div
                aria-label={t("scheduledTask.taskType", {
                  defaultValue: "Task type",
                })}
                className="segmented-tabs"
                role="group"
              >
                <button
                  aria-pressed={taskType === "once"}
                  className={`segmented-tab${
                    taskType === "once" ? " active" : ""
                  }`}
                  onClick={() => setTaskType("once")}
                  type="button"
                >
                  <CalendarClock size={13} strokeWidth={1.9} />
                  {t("scheduledTask.typeOnce", { defaultValue: "Once" })}
                </button>
                <button
                  aria-pressed={taskType === "recurring"}
                  className={`segmented-tab${
                    taskType === "recurring" ? " active" : ""
                  }`}
                  onClick={() => setTaskType("recurring")}
                  type="button"
                >
                  <Repeat size={13} strokeWidth={1.9} />
                  {t("scheduledTask.typeRecurring", {
                    defaultValue: "Recurring",
                  })}
                </button>
              </div>
            </div>

            {taskType === "once" ? (
              <label className="scheduled-tasks-field">
                <span>
                  {t("scheduledTask.startTime", { defaultValue: "Start time" })}
                </span>
                <input
                  onChange={(event) => setExecuteAtLocal(event.target.value)}
                  type="datetime-local"
                  value={executeAtLocal}
                />
              </label>
            ) : (
              <>
                <label className="scheduled-tasks-field">
                  <span>
                    {t("scheduledTask.scheduleFrequency", {
                      defaultValue: "Repeat cycle",
                    })}
                  </span>
                  <CustomSelect
                    onChange={(value) =>
                      setCronFrequency(value as CronFrequency)
                    }
                    options={[
                      {
                        value: "minutes",
                        label: t("scheduledTask.freqMinutes", {
                          defaultValue: "Every N minutes",
                        }),
                      },
                      {
                        value: "hours",
                        label: t("scheduledTask.freqHours", {
                          defaultValue: "Every N hours",
                        }),
                      },
                      {
                        value: "day",
                        label: t("scheduledTask.freqDaily", {
                          defaultValue: "Daily",
                        }),
                      },
                      {
                        value: "week",
                        label: t("scheduledTask.freqWeekly", {
                          defaultValue: "Weekly",
                        }),
                      },
                      {
                        value: "month",
                        label: t("scheduledTask.freqMonthly", {
                          defaultValue: "Monthly",
                        }),
                      },
                      {
                        value: "custom",
                        label: t("scheduledTask.freqCustom", {
                          defaultValue: "Custom cron",
                        }),
                      },
                    ]}
                    value={cronFrequency}
                  />
                </label>

                {cronFrequency === "minutes" && (
                  <label className="scheduled-tasks-field">
                    <span>
                      {t("scheduledTask.cronMinuteInterval", {
                        defaultValue: "Interval (minutes)",
                      })}
                    </span>
                    <input
                      max="59"
                      min="1"
                      onChange={(event) =>
                        setCronMinuteEvery(event.target.value)
                      }
                      type="number"
                      value={cronMinuteEvery}
                    />
                  </label>
                )}

                {cronFrequency === "hours" && (
                  <div className="scheduled-tasks-field-row">
                    <label className="scheduled-tasks-field">
                      <span>
                        {t("scheduledTask.cronHourInterval", {
                          defaultValue: "Interval (hours)",
                        })}
                      </span>
                      <input
                        max="23"
                        min="1"
                        onChange={(event) =>
                          setCronHourEvery(event.target.value)
                        }
                        type="number"
                        value={cronHourEvery}
                      />
                    </label>
                    <label className="scheduled-tasks-field">
                      <span>
                        {t("scheduledTask.cronMinuteOffset", {
                          defaultValue: "Minute of the hour",
                        })}
                      </span>
                      <CustomSelect
                        onChange={setCronHourMinute}
                        options={MINUTE_OPTIONS}
                        value={cronHourMinute}
                      />
                    </label>
                  </div>
                )}

                {cronFrequency === "day" && renderScheduleTime()}

                {cronFrequency === "week" && (
                  <>
                    <div className="scheduled-tasks-field">
                      <span>
                        {t("scheduledTask.scheduleWeekdays", {
                          defaultValue: "Weekdays",
                        })}
                      </span>
                      <div className="scheduled-tasks-weekdays" role="group">
                        {weekdayLabels.map((label, index) => (
                          <button
                            aria-pressed={cronWeekdays.includes(index)}
                            className={`scheduled-tasks-weekday${
                              cronWeekdays.includes(index) ? " active" : ""
                            }`}
                            key={index}
                            onClick={() => toggleCronWeekday(index)}
                            type="button"
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                    {renderScheduleTime()}
                  </>
                )}

                {cronFrequency === "month" && (
                  <>
                    <label className="scheduled-tasks-field">
                      <span>
                        {t("scheduledTask.scheduleMonthDay", {
                          defaultValue: "Day of the month",
                        })}
                      </span>
                      <CustomSelect
                        onChange={setCronMonthDay}
                        options={Array.from({ length: 31 }, (_, day) => ({
                          value: (day + 1).toString(),
                          label: (day + 1).toString(),
                        }))}
                        value={cronMonthDay}
                      />
                    </label>
                    {renderScheduleTime()}
                  </>
                )}

                {cronFrequency === "custom" && (
                  <label className="scheduled-tasks-field">
                    <span>
                      {t("scheduledTask.cronExpression", {
                        defaultValue: "Cron expression",
                      })}
                    </span>
                    <input
                      autoComplete="off"
                      onChange={(event) => setCronCustom(event.target.value)}
                      placeholder="0 9 * * 1-5"
                      spellCheck={false}
                      type="text"
                      value={cronCustom}
                    />
                  </label>
                )}

                <div className="scheduled-tasks-cron">
                  {cronFrequency !== "custom" && (
                    <div className="scheduled-tasks-cron-line">
                      <span className="scheduled-tasks-cron-label">
                        {t("scheduledTask.cronExpression", {
                          defaultValue: "Cron expression",
                        })}
                      </span>
                      <code className="scheduled-tasks-cron-expression">
                        {cronExpression}
                      </code>
                    </div>
                  )}
                  {cronFrequency === "custom" && (
                    <div className="scheduled-tasks-cron-hint">
                      {t("scheduledTask.cronHint", {
                        defaultValue:
                          "minute hour day-of-month month day-of-week, e.g. 0 9 * * 1-5",
                      })}
                    </div>
                  )}
                  {cronPreview?.error ? (
                    <div className="scheduled-tasks-cron-error" role="alert">
                      {cronPreview.error}
                    </div>
                  ) : (
                    <div className="scheduled-tasks-cron-runs">
                      <span className="scheduled-tasks-cron-label">
                        {t("scheduledTask.cronNextRuns", {
                          defaultValue: "Next runs",
                        })}
                      </span>
                      {cronPreview && cronPreview.runs.length > 0 ? (
                        cronPreview.runs.map((timestamp) => (
                          <span
                            className="scheduled-tasks-cron-run"
                            key={timestamp}
                          >
                            {formatCronRunTime(timestamp, locale)}
                          </span>
                        ))
                      ) : (
                        <span>
                          {t("scheduledTask.cronNoNextRun", {
                            defaultValue: "This expression never fires",
                          })}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}

            <label className="toggle-switch scheduled-tasks-switch-field scheduled-tasks-wake-toggle">
              <input
                checked={wakeWhenClosed}
                onChange={(event) => setWakeWhenClosed(event.target.checked)}
                type="checkbox"
              />
              <span className="toggle-slider" />
              <span>
                {t("scheduledTask.wakeWhenClosed", {
                  defaultValue: "Run even when the app is closed",
                })}
                <ApiSettingsHintIcon
                  hint={t("scheduledTask.wakeWhenClosedHint", {
                    defaultValue:
                      "After the app quits, the system scheduler launches it in the background shortly before the run time. A run missed while the computer was off runs once on the next launch.",
                  })}
                />
              </span>
            </label>
          </section>

          <section className="scheduled-tasks-form-section">
            <h3>
              {t("scheduledTask.runConfigSettingsTitle", {
                defaultValue: "Run configuration",
              })}
              {runMode === "workflow" && (
                <ApiSettingsHintIcon
                  hint={t("scheduledTask.workflow.defaultConfigHint", {
                    defaultValue:
                      "The settings below are the defaults for nodes without their own API config. {{SCRIPT_OUTPUT}} works in every node prompt.",
                  })}
                />
              )}
            </h3>
            {renderRunConfigFields()}
          </section>
        </div>

        <footer className="scheduled-tasks-form-footer">
          {formError && (
            <div className="scheduled-tasks-form-error" role="alert">
              <AlertCircle size={14} strokeWidth={1.8} />
              <span>{formError}</span>
            </div>
          )}
          <div className="scheduled-tasks-form-actions">
            {tasks.length > 0 && (
              <button
                className="scheduled-tasks-cancel-btn"
                onClick={closeForm}
                type="button"
              >
                {isEdit
                  ? t("scheduledTask.cancelEdit", { defaultValue: "Cancel" })
                  : t("scheduledTask.cancelCreate", {
                      defaultValue: "Cancel creation",
                    })}
              </button>
            )}
            <button
              className="scheduled-tasks-create-btn"
              disabled={isCreating || (taskScope === "project" && !directoryId)}
              type="submit"
            >
              {isCreating ? (
                <Loader2 className="spin" size={15} strokeWidth={2.2} />
              ) : isEdit ? (
                <Check size={15} strokeWidth={2.2} />
              ) : (
                <Plus size={15} strokeWidth={2.2} />
              )}
              {isEdit
                ? t("scheduledTask.saveConfig", { defaultValue: "Save" })
                : t("scheduledTask.create", { defaultValue: "Create task" })}
            </button>
          </div>
        </footer>
      </form>
    );
  };

  /** AI 生成页：只有一个描述输入框，提交后交给带定时任务工具的新会话。 */
  const renderAiCreate = (): React.JSX.Element => (
    <section
      aria-label={t("scheduledTask.tabAi", { defaultValue: "AI create" })}
      className={`scheduled-tasks-ai${isAiTransitioning ? " is-leaving" : ""}`}
    >
      <div className="scheduled-tasks-ai-inner">
        <ScheduledTasksAiIllustration />
        <h2>
          {t("scheduledTask.ai.title", {
            defaultValue: "Describe the scheduled task you want",
          })}
        </h2>
        <div className="scheduled-tasks-ai-composer">
          <FileMentionPopup
            onClose={handleAiCloseMention}
            onNavigateTo={replaceAiMentionQuery}
            onSelect={handleAiMentionSelect}
            onSelectBatch={handleAiMentionSelectBatch}
            portal
            projectId={directoryId || undefined}
            query={aiMentionQuery}
            ref={aiMentionPopupRef}
            style={aiMentionPopupStyle}
            textareaRef={aiRequestRef}
            visible={isAiMentionOpen}
          />
          <div
            aria-label={t("scheduledTask.ai.title", {
              defaultValue: "Describe the scheduled task you want",
            })}
            aria-multiline="true"
            className="scheduled-tasks-ai-input input-field-editable"
            contentEditable={!isAiTransitioning}
            data-empty="true"
            data-placeholder={t("scheduledTask.ai.placeholder", {
              defaultValue:
                "e.g. Every weekday at 9am, summarize yesterday's git commits and send them to me",
            })}
            onClick={handleAiRequestClick}
            onInput={handleAiInput}
            onKeyDown={handleAiRequestKeyDown}
            onPaste={handleAiPaste}
            ref={aiRequestRef}
            role="textbox"
            suppressContentEditableWarning
          />
          <div className="scheduled-tasks-ai-actions">
            <span className="scheduled-tasks-ai-shortcut">
              {t("scheduledTask.ai.shortcutHint", {
                defaultValue: "Enter to create · Shift + Enter for a new line",
              })}
            </span>
            <button
              className="scheduled-tasks-create-btn scheduled-tasks-ai-submit"
              disabled={isAiTransitioning || aiRequest.trim().length === 0}
              onClick={submitAiRequest}
              type="button"
            >
              {t("scheduledTask.ai.submit", {
                defaultValue: "Create with AI",
              })}
            </button>
          </div>
        </div>
      </div>
    </section>
  );

  const filterOptions: Array<{
    key: TaskFilter;
    label: string;
    count: number;
    disabled?: boolean;
  }> = [
    {
      key: "all",
      label: t("scheduledTask.filterAll", { defaultValue: "All" }),
      count: tasks.length,
    },
    {
      key: "project",
      label: t("scheduledTask.filterProject", {
        defaultValue: "Current project",
      }),
      count: projectTasks.length,
      disabled: !directoryId,
    },
    {
      key: "global",
      label: t("scheduledTask.filterGlobal", { defaultValue: "Global" }),
      count: globalTasks.length,
    },
  ];

  return (
    <div className="feature-page">
      <div className="scheduled-tasks-page">
        <div
          aria-label={t("scheduledTask.title", {
            defaultValue: "Scheduled tasks",
          })}
          className="segmented-tabs"
          role="tablist"
        >
          <button
            aria-selected={activeTab === "ai"}
            className={`segmented-tab${activeTab === "ai" ? " active" : ""}`}
            onClick={() => {
              handleCloseMention();
              setActiveTab("ai");
            }}
            role="tab"
            type="button"
          >
            <Sparkles size={14} strokeWidth={1.8} />
            <span>
              {t("scheduledTask.tabAi", { defaultValue: "AI create" })}
            </span>
          </button>
          <button
            aria-selected={activeTab === "manage"}
            className={`segmented-tab${
              activeTab === "manage" ? " active" : ""
            }`}
            onClick={() => {
              handleAiCloseMention();
              setActiveTab("manage");
            }}
            role="tab"
            type="button"
          >
            <Pencil size={14} strokeWidth={1.8} />
            <span>
              {t("scheduledTask.tabCustom", {
                defaultValue: "Custom create",
              })}
            </span>
            <small>{tasks.length}</small>
          </button>
        </div>

        <div
          className={`scheduled-tasks-panel-layout${
            activeTab === "ai" ? " is-ai" : ""
          }`}
          ref={layoutRef}
          style={
            {
              "--scheduled-tasks-split-width": `${sidebarWidth}px`,
            } as React.CSSProperties
          }
        >
          {activeTab === "ai" ? (
            renderAiCreate()
          ) : (
            <>
              <aside className="scheduled-tasks-sidebar">
                <div className="scheduled-tasks-sidebar-header">
                  <div
                    aria-label={t("scheduledTask.taskListLabel", {
                      defaultValue: "Scheduled task list",
                    })}
                    className="segmented-tabs"
                    role="group"
                  >
                    {filterOptions.map((option) => (
                      <button
                        aria-pressed={filter === option.key}
                        className={`segmented-tab${
                          filter === option.key ? " active" : ""
                        }`}
                        disabled={option.disabled}
                        key={option.key}
                        onClick={() => setFilter(option.key)}
                        type="button"
                      >
                        <span>{option.label}</span>
                        <small
                          aria-label={t("scheduledTask.taskCount", {
                            values: { count: option.count },
                            defaultValue: `${option.count} tasks`,
                          })}
                          className="scheduled-tasks-count"
                        >
                          {option.count}
                        </small>
                      </button>
                    ))}
                  </div>
                  <button
                    className="scheduled-tasks-new-btn"
                    onClick={openCreatePanel}
                    type="button"
                  >
                    <Plus size={14} strokeWidth={2.2} />
                    {t("scheduledTask.newTask", { defaultValue: "New task" })}
                  </button>
                </div>

                <div
                  aria-label={t("scheduledTask.taskListLabel", {
                    defaultValue: "Scheduled task list",
                  })}
                  className="scheduled-tasks-list-scroll"
                  role="list"
                >
                  {visibleTasks.length === 0 ? (
                    <div className="scheduled-tasks-empty">
                      <Clock size={28} strokeWidth={1.4} />
                      <span>
                        {tasks.length === 0
                          ? t("scheduledTask.emptyHint", {
                              defaultValue:
                                "No scheduled tasks yet. Create one on the right.",
                            })
                          : t("scheduledTask.emptyFiltered", {
                              defaultValue: "No tasks match this filter.",
                            })}
                      </span>
                    </div>
                  ) : (
                    visibleTasks.map(renderTaskItem)
                  )}
                </div>

                <div className="scheduled-tasks-sidebar-footer">
                  {!isExecutorReady && (
                    <div className="scheduled-tasks-warning">
                      <AlertCircle size={13} strokeWidth={1.8} />
                      <span>
                        {t("scheduledTask.executorUnavailable", {
                          defaultValue:
                            "AI Loop unavailable — tasks will not run until the chat is ready.",
                        })}
                      </span>
                    </div>
                  )}
                  {(filter !== "global" &&
                    directoryId &&
                    projectTasks.length > 0) ||
                  (filter !== "project" && globalTasks.length > 0) ? (
                    <div className="scheduled-tasks-scope-actions">
                      {filter !== "global" &&
                        directoryId &&
                        projectTasks.length > 0 && (
                          <button
                            className="scheduled-tasks-clear-btn"
                            onClick={() => setClearOpen(true)}
                            type="button"
                          >
                            <Trash2 size={13} strokeWidth={1.8} />
                            {t("scheduledTask.clearProject", {
                              defaultValue: "Clear current project tasks",
                            })}
                          </button>
                        )}
                      {filter !== "project" && globalTasks.length > 0 && (
                        <button
                          className="scheduled-tasks-clear-btn"
                          onClick={() => setClearGlobalOpen(true)}
                          type="button"
                        >
                          <Trash2 size={13} strokeWidth={1.8} />
                          {t("scheduledTask.clearGlobal", {
                            defaultValue: "Clear global tasks",
                          })}
                        </button>
                      )}
                    </div>
                  ) : null}
                </div>
              </aside>

              <div
                className="panel-resizer layout-resizer split-resizer scheduled-tasks-split-resizer"
                role="separator"
                aria-label={t("scheduledTask.resizeSidebar", {
                  defaultValue: "Resize list panel",
                })}
                aria-orientation="vertical"
                onPointerDown={handleResizeStart}
              />

              <main className="scheduled-tasks-content">
                {panelMode === "details" ? renderDetails() : renderCreateForm()}
              </main>
            </>
          )}
        </div>

        {isAiTransitioning && (
          <div
            aria-live="polite"
            className="scheduled-tasks-ai-transition"
            role="status"
          >
            <Loader2 className="spin" size={18} strokeWidth={2.2} />
            <span className="scheduled-tasks-ai-transition-title">
              {t("scheduledTask.ai.transitionTitle", {
                defaultValue: "Opening the AI chat",
              })}
            </span>
          </div>
        )}
      </div>

      <ConfirmDialog
        cancelLabel={t("scheduledTask.cancelDelete", {
          defaultValue: "Cancel",
        })}
        confirmLabel={t("scheduledTask.delete", { defaultValue: "Delete" })}
        message={t("scheduledTask.confirmDelete", {
          defaultValue: "Delete this scheduled task?",
          values: { name: deleteTarget?.name ?? "" },
        })}
        onCancel={() => setDeleteTargetId(null)}
        onConfirm={confirmDelete}
        open={deleteTargetId !== null}
        title={t("scheduledTask.delete", { defaultValue: "Delete" })}
        variant="danger"
      />
      <ConfirmDialog
        cancelLabel={t("scheduledTask.cancelDelete", {
          defaultValue: "Cancel",
        })}
        confirmLabel={t("scheduledTask.clearProject", {
          defaultValue: "Clear current project tasks",
        })}
        message={t("scheduledTask.confirmClearProject", {
          defaultValue:
            "Remove all scheduled tasks for the current project? This cannot be undone.",
        })}
        onCancel={() => setClearOpen(false)}
        onConfirm={confirmClear}
        open={clearOpen}
        title={t("scheduledTask.clearProject", {
          defaultValue: "Clear current project tasks",
        })}
        variant="danger"
      />
      <ConfirmDialog
        cancelLabel={t("scheduledTask.cancelDelete", {
          defaultValue: "Cancel",
        })}
        confirmLabel={t("scheduledTask.clearGlobal", {
          defaultValue: "Clear global tasks",
        })}
        message={t("scheduledTask.confirmClearGlobal", {
          defaultValue:
            "Remove all global scheduled tasks? This cannot be undone.",
        })}
        onCancel={() => setClearGlobalOpen(false)}
        onConfirm={confirmClearGlobal}
        open={clearGlobalOpen}
        title={t("scheduledTask.clearGlobal", {
          defaultValue: "Clear global tasks",
        })}
        variant="danger"
      />
    </div>
  );
}
