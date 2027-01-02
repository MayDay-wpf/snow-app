import type { AuxiliaryRequestOptions } from "../../shared/auxiliaryRequest";
import type { ImageGenerationNativeApi } from "../../shared/imageGeneration";
import type { HtmlPreviewDocument } from "../../shared/htmlPreview";
import type {
  BackupCosConfig,
  BackupOssConfig,
  BackupR2Config,
  BackupTarget,
} from "../../shared/backupSchedule";
import type { MessageOrigin } from "../../preload/types/api";
import type {
  ChatVideoUploadInput,
  ChatVideoUploadResult,
} from "../../shared/videoUpload";
import type {
  ProxyProbeInput,
  ProxyProbeResult,
} from "../../preload/types/settings";
import type {
  PromptOptimizationRequest,
  PromptOptimizationResult,
} from "../../preload/types/promptOptimization";
import type {
  ReplyPredictionRequest,
  ReplyPredictionResult,
  ToolCorrectionRequest,
  ToolCorrectionResponse,
  LastMessageUsage,
} from "../../preload/types/chat";

export type NativePromptOptimizationRequest = Omit<
  PromptOptimizationRequest,
  "bindingHandle" | "codebaseContext"
> & { projectContextJson?: string; projectBindingJson?: string };
export type NativePromptOptimizationResult = {
  content: string;
  contextReportJson?: string;
  contextHandle?: string;
  reviewRequired?: boolean;
  warningsJson?: string;
};
export type AppStorageInfo = {
  directoryPath: string;
  databasePath: string;
  archiveDatabasePath: string;
};

/** source map 换算结果：行列均为 0 起，列按 UTF-16 计。 */
export type BrowserSourceMapLocation = {
  sourceLine: number;
  sourceColumn: number;
  generatedLine: number;
  generatedColumn: number;
};
export type BrowserScriptTextMatch = {
  sourceIndex?: number | null;
  line: number;
  column: number;
  snippet: string;
};

export type ApiConfigInput = {
  profileName: string;
  /** 编辑重命名时传原配置名;新建/未改名时不传。 */
  previousProfileName?: string;
  displayName: string;
  isActive: boolean;
  baseUrl: string;
  baseUrlMode: string;
  apiKey: string;
  requestMethod: string;
  advancedModel: string;
  basicModel: string;
  supportsVision: boolean;
  visionBaseUrl: string;
  visionBaseUrlMode: string;
  visionApiKey: string;
  visionRequestMethod: string;
  visionModel: string;
  maxContextTokens?: number;
  maxTokens?: number;
  streamIdleTimeoutSec?: number;
  enableAutoCompress: boolean;
  autoCompressThreshold?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  partialRetryMaxChars?: number;
  systemPromptIdsJson: string;
  customHeaderSchemeId: string;
  configJson: string;
  source: string;
};

/** OAuth 登录服务商（内置 provider + 插件 provider，后端 listOAuthProviders 返回）。 */
export type OAuthProviderInfo = {
  id: string;
  displayName: string;
  defaultModel: string;
  defaultMaxContextTokens: number;
  /** redirect | manual | device */
  flow: string;
  /** 插件提供的说明与图标（lucide:Name / data: / https: URL）。 */
  description?: string;
  icon?: string;
  /** 来源插件 id；内置 provider 为空。 */
  pluginId?: string;
  /** 插件通过 fetch 接管传输层：原生流式、重试与工具归一化不再生效。 */
  takesOverTransport: boolean;
  /** 插件渲染层自定义登录面板入口；为空时使用宿主默认面板。 */
  panelEntry?: string;
  /** 自定义登录面板标题。 */
  panelTitle?: string;
};

/** OAuth 登录会话（回调端口仅登录期间监听本机）。 */
export type OAuthLoginStart = {
  sessionId: string;
  provider: string;
  authUrl: string;
  port: number;
  /** 本机回调端口不可用时为 true，需要用户手动粘贴回调 URL。 */
  manualMode: boolean;
  defaultModel: string;
  flow: string;
  /** 设备码流程的用户码与插件说明。 */
  userCode?: string;
  instructions?: string;
  /** 自定义面板上下文：state / PKCE / 插件会话（JSON 字符串）。 */
  state: string;
  nonce: string;
  redirectUri: string;
  codeChallenge: string;
  codeVerifier: string;
  pluginSession?: string;
  /** Snow AI Router 站点地址（其余服务商为空）。 */
  serverUrl?: string;
};

/** Snow AI Router 登录后可选的渠道（路由分组）。 */
export type OAuthRouterChannel = {
  id: string;
  name: string;
  description: string;
  ratio: string;
  models: string[];
  hasKey: boolean;
};

export type OAuthLoginStatus = {
  provider: string;
  /** pending | success | error | cancelled */
  status: string;
  error?: string;
  profileName?: string;
  displayName?: string;
  email?: string;
  planType?: string;
  availableModels: string[];
  authUrl: string;
  manualMode: boolean;
  flow: string;
  userCode?: string;
  instructions?: string;
  channels?: OAuthRouterChannel[];
  serverUrl?: string;
  connectedProfiles?: string[];
  skippedProfiles?: string[];
};

/** 订阅配额单项；remainingPercent 为 0-100 的剩余百分比。 */
export type OAuthQuotaBucket = {
  key: string;
  label: string;
  remainingPercent?: number | null;
  resetAtMs?: number | null;
};

export type OAuthQuotaGroup = {
  id: string;
  label: string;
  buckets: OAuthQuotaBucket[];
};

export type OAuthQuotaSnapshot = {
  provider: string;
  plan?: string | null;
  groups: OAuthQuotaGroup[];
  fetchedAtMs: number;
};

export type ApiConfigRecord = ApiConfigInput & {
  id: string;
  updatedAt: string;
  /** 列表展示顺序号（越小越靠前），由拖拽 / 上移下移维护。 */
  sortOrder: number;
};

/** 导入文件预览中的单条配置（不含密钥，仅用于同名冲突确认）。 */
export type ApiConfigImportPreviewItem = {
  profileName: string;
  displayName: string;
  baseUrl: string;
  requestMethod: string;
  advancedModel: string;
};

export type ApiConfigImportPreview = {
  profiles: ApiConfigImportPreviewItem[];
  /** 文件中无法识别而被忽略的条目数。 */
  skippedCount: number;
};

export type ApiConfigImportOutcome = {
  importedCount: number;
  overwrittenCount: number;
  renamedCount: number;
  skippedCount: number;
  /** 导入后按文件中的激活标记切换了启用配置时，返回该配置名。 */
  activatedProfileName?: string | null;
};

/** 导出结果：迁移文档文本 + 实际导出条数 + 建议文件名。 */
export type ApiConfigExportResult = {
  content: string;
  exportedCount: number;
  /** 保存对话框预填文件名（单个用名称，多个用「首个名称等N个」）。 */
  fileName: string;
};

/** 列表型配置（系统提示词 / 自定义请求头）导出结果。 */
export type ConfigListExportResult = {
  content: string;
  exportedCount: number;
  fileName: string;
};

/** 列表型配置导入预览（不写库）。 */
export type ConfigListImportPreview = {
  names: string[];
  skippedCount: number;
};

/** 列表型配置导入执行结果。 */
export type ConfigListImportOutcome = {
  importedCount: number;
  overwrittenCount: number;
  renamedCount: number;
  skippedCount: number;
};

/** 支持批量迁移的非 LLM 配置类别。 */
export type ModelConfigTransferKind =
  "imagegen" | "decision" | "embedding" | "reranking";

export type ModelConfigTransferItem = {
  id: string;
  name: string;
  model: string;
  /** 与现有配置同 id 或同名。 */
  conflict: boolean;
};

export type ModelConfigImportPreview = {
  items: ModelConfigTransferItem[];
  conflictNames: string[];
  skippedCount: number;
};

export type ModelConfigImportOutcome = {
  importedCount: number;
  overwrittenCount: number;
  renamedCount: number;
  skippedCount: number;
};

export type CodebaseSettingsInput = {
  profileName: string;
  /** 选中的嵌入 / 重排模型 id（空 = 未选择）；模型配置存于 embedding_models / reranking_models。 */
  embeddingModelId?: string;
  rerankingModelId?: string;
  /** 旧版内联模型字段：仅 Snow CLI 同步写入，Rust 写入后立即迁入模型列表。 */
  embeddingType?: string;
  embeddingModelName?: string;
  embeddingBaseUrl?: string;
  embeddingApiKey?: string;
  embeddingDimensions?: number;
  batchMaxLines: number;
  batchConcurrency: number;
  chunkingMaxLinesPerChunk: number;
  chunkingMinLinesPerChunk: number;
  chunkingMinCharsPerChunk: number;
  chunkingOverlapLines: number;
  modelContextLength?: number;
  rerankingModelName?: string;
  rerankingBaseUrl?: string;
  rerankingApiKey?: string;
  rerankingContextLength?: number;
  rerankingTopN: number;
  /** 代理审查选用的决策模型 id（空 = 使用基础 LLM 模型）；导入 Snow CLI 配置时原样保留。 */
  agentReviewModelId: string;
  /** 决策模型审查的相关性阈值（0-1）；null = 二分类 choice 判定；导入 Snow CLI 配置时原样保留。 */
  agentReviewRelevanceThreshold: number | null;
  configJson: string;
  source: string;
};

export type CodebaseProjectScopeSettings = {
  projectId: string;
  enabled?: boolean;
  enableAgentReview?: boolean;
  enableReranking?: boolean;
};

export type UsageRecord = {
  id: string;
  conversationId: string;
  responseId: string;
  model: string;
  apiProfileName: string;
  apiConfigId: string;
  requestMethod: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  status: string;
  isSubAgent: boolean;
  directoryId: string;
  createdAt: string;
  totalTokens: number;
  effectiveCacheReadTokens: number;
  nonCachedInputTokens: number;
};

export type UsageRecordPage = {
  items: UsageRecord[];
  total: number;
};

export type UsageSummary = {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheCreationInputTokens: number;
  totalCacheReadInputTokens: number;
  totalRequests: number;
  errorRequests: number;
  totalTokens: number;
  effectiveCacheReadTokens: number;
  nonCachedInputTokens: number;
};

export type DailyUsageBreakdown = {
  date: string;
  totalRequests: number;
  errorRequests: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheCreationInputTokens: number;
  totalCacheReadInputTokens: number;
  totalTokens: number;
};

export type ModelUsageBreakdown = {
  model: string;
  requestMethod: string;
  totalRequests: number;
  errorRequests: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheCreationInputTokens: number;
  totalCacheReadInputTokens: number;
  totalTokens: number;
};

export type HourlyUsageCell = {
  weekday: number;
  hour: number;
  totalRequests: number;
  totalTokens: number;
};

export type UsageActivity = {
  hourly: HourlyUsageCell[];
  activeDays: number;
  averageActiveDayTokens: number;
  busiestDay: string;
  busiestDayTokens: number;
  currentStreak: number;
  longestStreak: number;
  firstDay: string;
};

export type UsageProfileInfo = {
  name: string;
  topModel: string;
  totalTokens: number;
  totalRequests: number;
};

export type AppLogInput = {
  level: string;
  module: string;
  func: string;
  line?: number;
  message: string;
  input?: string;
  output?: string;
  duration?: string;
  context?: string;
  error?: string;
  source: string;
};

/** Result of running a scheduled-task pre-script in the Rust backend. */
export type PreScriptResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};

/** 系统级唤醒注册参数（定时任务「关闭后仍执行」）。 */
export type ScheduledWakeOptions = {
  /** 下次任务时间（ISO）；省略表示清除注册。 */
  at?: string;
  label: string;
  program: string;
  args: string[];
  env?: Record<string, string>;
};

export type ScheduledWakeResult = {
  registered: boolean;
  launchAt?: string;
};

export type AppLogRecord = {
  id: string;
  level: string;
  module: string;
  func: string;
  line?: number;
  message: string;
  input: string;
  output: string;
  duration: string;
  context: string;
  error: string;
  source: string;
  createdAt: string;
};

export type AppLogPage = {
  items: AppLogRecord[];
  total: number;
};

/** 导出文件片段：fileName 不含扩展名，由主进程补 .log / .json。 */
export type AppLogExportFile = {
  fileName: string;
  content: string;
  count: number;
};

export type PrivacyApiConfig = {
  url: string;
  apiKey: string;
  model: string;
};

export type PrivacyToolResultsConfig = {
  tools: string[];
};

export type PrivacySettings = {
  enabled: boolean;
  mode: string;
  api: PrivacyApiConfig;
  toolResults: PrivacyToolResultsConfig;
  /** 关闭的本地脱敏规则 id；省略时后端保留已存储值。 */
  disabledRules?: string[];
  /** 自定义脱敏规则；省略时后端保留已存储值。 */
  customRules?: PrivacyCustomRule[];
  allowlist?: string[];
  words?: PrivacyWord[];
};

export type PrivacyWord = {
  value: string;
  ignoreCase?: boolean;
  wholeWord?: boolean;
};

export type PrivacyCustomRule = {
  id: string;
  name: string;
  pattern: string;
  /** 遮罩的捕获组，0 为整段匹配。 */
  group: number;
  /** 替换文本；为空时按字符替换为 *。 */
  replacement: string;
  enabled: boolean;
  category?: string;
  groups?: number[];
  action?: "mask" | "warn" | "block";
  guards?: string[];
  allowlist?: string[];
};

export type PrivacyRuleInfo = {
  id: string;
  group: string;
  label: string;
  example: string;
};

/** Per-conversation Goal/WorkTree/WorkFlow Mode overrides. `null` means the
 *  conversation has never been configured and follows the global default. */
export type ConversationModesResult = {
  goalMode: boolean | null;
  worktreeMode: boolean | null;
  workflowMode: boolean | null;
  goalModeTokenBudget: number | null;
  swarmMode: boolean | null;
};

/** 蜂群看板帖子。authorKind: user | main | sub_agent。 */
export type SwarmBoardPost = {
  id: number;
  authorKind: string;
  authorConversationId: string;
  authorLabel: string;
  topic: string;
  content: string;
  createdAt: number;
};

export type ConversationRuntimeConfig = {
  thinkingStrength: string | null;
  responsesFastMode: string | null;
};

export type WorkflowNodeSessionRecord = {
  conversationId: string;
  parentConversationId: string;
  flowId: string;
  /** Flow 级文件检查点：flow 首节点执行前拍摄，回滚时恢复以撤销节点文件改动。 */
  flowCheckpointId: string;
  nodeId: string;
  nodeName: string;
  runStatus: string;
  errorMessage: string;
  handoffContent: string;
  createdAt: string;
  updatedAt: string;
};

/** WorkFlow run 级状态（父会话 + flow 隔离一行）。跨重启持久化，
 *  支持从最后一个已执行节点恢复执行而非丢失全部进度。 */
export type WorkflowRunRecord = {
  parentConversationId: string;
  flowId: string;
  runStatus: string;
  currentNodeIndex: number;
  lastHandoff: string;
  totalTokens: number;
  flowCheckpointId: string;
  directoryId: string;
  errorMessage: string;
  createdAt: string;
  updatedAt: string;
};

/** WorkFlow 画布持久化记录（替代 localStorage）。 */
export type WorkflowCanvasRecord = {
  parentConversationId: string;
  interactionId: string;
  canvasJson: string;
  updatedAt: string;
};

/** Rust 端图校验结果（拓扑收敛的唯一实现）。 */
export type WorkflowGraphValidationResult = {
  order: string[];
  errors: string[];
};
export type ThemeMode = "system" | "light" | "dark";

export type ThemePalette = {
  bgPrimary: string;
  bgSecondary: string;
  bgTertiary: string;
  bgHover: string;
  bgActive: string;
  chromeBg: string;
  appBg: string;
  borderColor: string;
  borderLight: string;
  borderSubtle: string;
  textPrimary: string;
  textSecondary: string;
  textTertiary: string;
  textMuted: string;
  accentGreen: string;
  accentGreenBg: string;
  accentGreenText: string;
  accentRed: string;
  accentRedBg: string;
  accentRedText: string;
  accentBlue: string;
  accentBlueBg: string;
  accentBlueText: string;
  onSolid: string;
  selectionBg: string;
  focusRing: string;
};

export type CustomTheme = {
  light: ThemePalette;
  dark: ThemePalette;
};

export type ThemeBackground = {
  enabled: boolean;
  /** 背景来源：image（自定义图片）| pet（桌面宠物 idle 动画） */
  source: string;
  /** 背景图片列表（source 为 image 时生效，首张为初始显示图） */
  imagePaths: string[];
  /** 宠物背景使用的已安装宠物 id */
  petId: string;
  /** 宠物背景大小：相对视口高度的比例 */
  petScale: number;
  opacity: number;
  blur: number;
  /** 是否开启自动轮播（图片数量 >= 2 时生效） */
  carouselEnabled: boolean;
  /** 轮播切换间隔（秒） */
  carouselIntervalSecs: number;
  /** 轮播播放顺序：sequential | random */
  carouselOrder: string;
  /** 当前显示 / 固定的背景图路径（空表示取列表首张） */
  currentImagePath: string;
};

export type ThemeSettings = {
  mode: ThemeMode;
  presetId: string;
  layoutStyle: string;
  density: string;
  custom: CustomTheme;
  background: ThemeBackground;
};

export type KeyboardShortcutConfig = {
  key: string;
  enabled: boolean;
  foregroundOnly: boolean;
};

export type KeyboardShortcutsSettings = {
  cancelSession: KeyboardShortcutConfig;
  openSearch: KeyboardShortcutConfig;
  openMemo: KeyboardShortcutConfig;
  saveInputAsMemo: KeyboardShortcutConfig;
  openTodo: KeyboardShortcutConfig;
  cycleProject: KeyboardShortcutConfig;
  openProjectExplorer: KeyboardShortcutConfig;
  openProjectMemory: KeyboardShortcutConfig;
  openScheduledTasks: KeyboardShortcutConfig;
  openPlugins: KeyboardShortcutConfig;
  cycleApiProfile: KeyboardShortcutConfig;
  toggleWindow: KeyboardShortcutConfig;
  togglePet: KeyboardShortcutConfig;
  focusInput: KeyboardShortcutConfig;
  toggleSidebar: KeyboardShortcutConfig;
  toggleRightPanel: KeyboardShortcutConfig;
  newChat: KeyboardShortcutConfig;
  sendMessage: KeyboardShortcutConfig;
  sendMessageNow: KeyboardShortcutConfig;
  stopGeneration: KeyboardShortcutConfig;
  prevConversation: KeyboardShortcutConfig;
  nextConversation: KeyboardShortcutConfig;
  scrollToTop: KeyboardShortcutConfig;
  scrollToBottom: KeyboardShortcutConfig;
  openSettings: KeyboardShortcutConfig;
  copyLastResponse: KeyboardShortcutConfig;
  toggleRightPanelFullscreen: KeyboardShortcutConfig;
  showShortcutHelp: KeyboardShortcutConfig;
  toggleMessageTime: KeyboardShortcutConfig;
  uiZoomIn: KeyboardShortcutConfig;
  uiZoomOut: KeyboardShortcutConfig;
  uiZoomReset: KeyboardShortcutConfig;
  newChatInNewWindow: KeyboardShortcutConfig;
  cycleDetachedWindow: KeyboardShortcutConfig;
  browserToggleShareWithAgent: KeyboardShortcutConfig;
  browserPickElement: KeyboardShortcutConfig;
  openUserMessageRail: KeyboardShortcutConfig;
  gitStageAll: KeyboardShortcutConfig;
  gitCommit: KeyboardShortcutConfig;
  gitRefresh: KeyboardShortcutConfig;
};

export type CodebaseEmbedProgress = {
  phase: string;
  totalFiles: number;
  processedFiles: number;
  totalChunks: number;
  processedChunks: number;
  currentFile: string;
  error: string;
  elapsedMs: number;
};

export type CodebaseIndexStats = {
  totalChunks: number;
  totalFiles: number;
  totalSizeBytes: number;
  isIndexed: boolean;
};

export type CodebaseIndexedFile = {
  relativePath: string;
  filePath: string;
  chunkCount: number;
  startLine: number;
  endLine: number;
  sizeBytes: number;
  updatedAt: string;
};

export type CodebaseIndexedFilePage = {
  items: CodebaseIndexedFile[];
  total: number;
  page: number;
  pageSize: number;
};

export type CodebaseSphereRelatedFile = {
  index: number;
  similarity: number;
};

export type CodebaseSphereNode = {
  index: number;
  relativePath: string;
  chunkCount: number;
  startLine: number;
  endLine: number;
  sizeBytes: number;
  x: number;
  y: number;
  z: number;
  related: CodebaseSphereRelatedFile[];
};

export type CodebaseSphereEdge = {
  a: number;
  b: number;
  similarity: number;
};

export type CodebaseSphereLayout = {
  nodes: CodebaseSphereNode[];
  edges: CodebaseSphereEdge[];
};

export type CodebaseScanPreview = {
  fileCount: number;
  estimatedChunks: number;
  totalSizeBytes: number;
};

export type CodebaseSyncProgress = {
  phase: string;
  filesToEmbed: number;
  processedFiles: number;
  deletedFiles: number;
  skippedFiles: number;
  currentFile: string;
  error: string;
};

export type CodebaseSyncResult = {
  changed: boolean;
  embeddedFiles: number;
  deletedFiles: number;
  skippedFiles: number;
  error: string;
};

export type ResumableCodebaseSession = {
  sessionId: string;
  projectId: string;
  status: string;
  totalFiles: number;
  processedFiles: number;
  totalChunks: number;
  processedChunks: number;
  currentFile: string;
  error: string;
  createdAt: string;
  updatedAt: string;
};

/** 项目最近一次失败的索引运行（保留到下次索引开始，供代码库面板回看）。 */
export type CodebaseEmbedFailure = {
  sessionId: string;
  error: string;
  processedFiles: number;
  totalFiles: number;
  updatedAt: string;
};

export type SystemPromptItemInput = {
  promptId: string;
  name: string;
  content: string;
  isActive: boolean;
  sortOrder: number;
  scope?: "global" | "project";
  projectId?: string;
};

export type SystemPromptItemRecord = Omit<SystemPromptItemInput, "scope"> & {
  id: string;
  scope: "global" | "project";
  projectId?: string;
  updatedAt: string;
};

export type CustomHeaderSchemeInput = {
  schemeId: string;
  name: string;
  headersJson: string;
  isActive: boolean;
  sortOrder: number;
};

export type CustomHeaderSchemeRecord = CustomHeaderSchemeInput & {
  id: string;
  updatedAt: string;
};

export type CustomCommandScope = "global" | "project";
export type CustomCommandType = "prompt" | "bash";

export type CustomCommandInput = {
  commandId: string;
  scope: CustomCommandScope;
  projectId: string;
  name: string;
  commandType: CustomCommandType;
  content: string;
  description: string;
  enabled: boolean;
  sortOrder: number;
};

export type CustomCommandRecord = CustomCommandInput & {
  /** 全局指令被同名项目指令覆盖时为 true */
  shadowed: boolean;
  updatedAt: string;
};

export type WorkspaceDirectoryKind = "local" | "ssh";

export type WorkspaceDirectoryInput = {
  directoryId: string;
  name: string;
  path: string;
  kind: WorkspaceDirectoryKind;
  isActive: boolean;
  sortOrder: number;
  source: string;
};

export type WorkspaceDirectoryRecord = WorkspaceDirectoryInput & {
  id: string;
  updatedAt: string;
  /** 最近一次校验得到的路径状态；unknown 表示尚未校验过。 */
  pathState: string;
  /** 最近一次确认存在时的绝对路径（路径失效后用于提示与重新定位）。 */
  lastKnownPath: string;
};

export type WorkspaceDirectoryPathState =
  | "unknown"
  | "ok"
  | "missing"
  | "mismatch"
  | "offline"
  | "permission_error"
  | "remote";

export type WorkspaceDirectoryVerifyReport = {
  directoryId: string;
  path: string;
  kind: string;
  state: WorkspaceDirectoryPathState | string;
  lastKnownPath: string;
};

/** 添加本地目录前的 Git 环境探测结果。 */
export type WorkspaceGitState = {
  gitAvailable: boolean;
  isRepository: boolean;
};

export type WorkspaceRelinkRecord = {
  relinkId: string;
  oldDirectoryId: string;
  newDirectoryId: string;
  oldPath: string;
  newPath: string;
  movedBy: string;
  createdAt: string;
  undoneAt?: string | null;
};

export type WorkspaceRelinkReport = {
  relinkId: string;
  oldDirectoryId: string;
  newDirectoryId: string;
  oldPath: string;
  newPath: string;
  dryRun: boolean;
  merged: boolean;
  conversations: number;
  archivedConversations: number;
  memories: number;
  memos: number;
  scheduledTasks: number;
  collectionsTouched: number;
  settingsKeysMoved: number;
  pathsRewritten: number;
  checkpointsRewritten: number;
  codebaseReindexRequired: boolean;
  archiveUpdated: boolean;
  notes: string[];
};

/** 项目合集 / 关联项目组：收纳项目的纯元数据容器（不对应磁盘目录）。 */
export type ProjectCollectionRecord = {
  id: string;
  collectionId: string;
  name: string;
  /** 合集统一识别色（#rrggbb）：关联项目组的圆点标识色 */
  color: string;
  sortOrder: number;
  /** 收纳的项目 directory_id 列表（按加入顺序） */
  memberDirectoryIds: string[];
  /** 参与关联项目组的成员子集：断连的成员只留在合集里 */
  linkedDirectoryIds: string[];
  createdAt: string;
  updatedAt: string;
};

export type RemoteDraftStatus = "pending" | "conflict";

export type RemoteDraftInput = {
  profileId: string;
  workspaceId: string;
  remotePath: string;
  baseVersionJson: string;
  content: string;
  status: RemoteDraftStatus;
};

export type RemoteDraftRecord = RemoteDraftInput & {
  id: string;
  updatedAt: string;
};

export type IdeInfo = {
  id: string;
  name: string;
  executable: string;
};

export type FileSearchResult = {
  path: string;
  relativePath: string;
  name: string;
  isDirectory: boolean;
  matchedName: boolean;
  lineMatches: Array<{ line: number; text: string }>;
};

export type DirectoryEntry = {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
};

export type FileContentResult = {
  content: string;
  isBinary: boolean;
  isImage: boolean;
  isSvg: boolean;
  mimeType: string;
  encoding: string;
  size: number;
};

export type PreviewColumn = {
  name: string;
  dataType: string;
  notNull: boolean;
  primaryKey: boolean;
};

export type PreviewTable = {
  name: string;
  kind: "table" | "view";
  columns: PreviewColumn[];
};

export type PreviewMerge = {
  row: number;
  column: number;
  rowSpan: number;
  columnSpan: number;
};

export type PreviewGrid = {
  name: string;
  headers: string[];
  rowOffset: number;
  columnOffset: number;
  rows: (string | null)[][];
  totalRows: number;
  totalColumns: number;
  truncatedRows: boolean;
  truncatedColumns: boolean;
  rowLimit: number;
  merges: PreviewMerge[];
};

export type FilePreviewKind =
  "spreadsheet" | "database" | "xlsx" | "docx" | "pptx";

export type FilePreviewReason =
  | "not_found"
  | "unsupported"
  | "too_large"
  | "format_mismatch"
  | "parse_failed"
  | "read_failed";

/** 文件查看器结构化预览的判别式结果（Rust read_file_preview）。 */
export type FilePreviewResult = {
  status: "ready" | "unavailable" | "passthrough";
  kind: FilePreviewKind | "";
  reason: FilePreviewReason | "";
  detail: string;
  signature: string;
  size: number;
  limit: number;
  textAvailable: boolean;
  sheets: string[];
  tables: PreviewTable[];
  truncatedTables: boolean;
  grid?: PreviewGrid | null;
  gridError: string;
  walPending: boolean;
  data?: Uint8Array | null;
  digest: string;
};

export type ResolvedFileLink = {
  path: string;
  isDirectory: boolean;
};

export type FailedWorkspaceDelete = {
  path: string;
  error: string;
};

export type BatchWorkspaceDeleteResult = {
  deleted: string[];
  failed: FailedWorkspaceDelete[];
};

export type FailedWorkspaceCopy = {
  source: string;
  error: string;
};

/** 本地复制结果：copied 为落盘后的条目（另存时名称可能变化），failed 为失败的源文件。 */
export type BatchWorkspaceCopyResult = {
  copied: DirectoryEntry[];
  failed: FailedWorkspaceCopy[];
};

export type McpServerConfigInput = {
  serverId: string;
  name: string;
  transportType: string;
  url: string;
  command: string;
  argsJson: string;
  envJson: string;
  headersJson: string;
  /** HTTP 传输是否走 OAuth 浏览器授权（非 HTTP 传输忽略该标记）。 */
  oauth: boolean;
  /** 工具延迟加载：工具 schema 不进请求上下文，改为经 toolSearch 按需搜索注入。 */
  deferLoading: boolean;
  enabled: boolean;
  timeoutMs?: number;
  sortOrder: number;
  source: string;
};

export type LspServerConfigInput = {
  /** 语言标识（唯一键，如 rust / python / go） */
  lang: string;
  /** 启动命令，如 rust-analyzer */
  command: string;
  /** 命令参数 JSON 数组字符串，如 ["--stdio"] */
  argsJson: string;
  /** 关联文件扩展名 JSON 数组字符串，如 [".rs"] */
  fileExtensionsJson: string;
  /** 安装提示命令；空值省略（napi Option<String> 不接受 null） */
  installCommand?: string | null;
  /** 初始化选项 JSON 对象字符串；空值省略（napi Option<String> 不接受 null） */
  initializationOptionsJson?: string | null;
  enabled: boolean;
  sortOrder: number;
  /** 来源：seed / legacy / manual / config-manage 等 */
  source: string;
};

export type LspServerConfigRecord = LspServerConfigInput & {
  id: string;
  updatedAt: string;
};

/** LSP 命令安装探测结果（PATH 扫描，无副作用）。 */
export type LspCommandProbeResult = {
  command: string;
  installed: boolean;
  path: string | null;
};

/** 项目技术栈检测结果（native 扫描项目根目录，纯文件系统、无副作用）。 */
export type ProjectStackDetection = {
  /** 相对项目根的目录（"" = 根目录，如 "frontend"、"packages/web"） */
  path: string;
  /** 语言标识：typescript / rust / go / python / java / csharp / php / ruby / lua / kotlin */
  lang: string;
  /** 命中的标志文件名（package.json / Cargo.toml / go.mod 等） */
  marker: string;
};

/** 语言服务器会话运行时状态（native ServerManager 内存态快照，实时轮询用）。 */
export type LspSessionStatus = {
  resources?: import("../../preload/types/lsp").LspResourceSnapshot | null;
  /** 语言标识（rust / typescript / python ...） */
  lang: string;
  /** 会话项目根目录（绝对路径） */
  projectRoot: string;
  /** running | dead | exited（进程已退出但会话未标记） */
  status: "running" | "dead" | "exited";
  /** 会话重启次数 */
  restartCount: number;
  /** 最近使用时间（unix 毫秒） */
  lastUsedMs: number;
  /** 异常状态说明（running 时为 null） */
  error: string | null;
};

export type HookScope = "global" | "project";

export type HookConfigInput = {
  hookType: string;
  scope: HookScope;
  projectId?: string;
  rulesJson: string;
};

export type HookConfigRecord = {
  hookType: string;
  scope: HookScope;
  projectId: string;
  rulesJson: string;
  updatedAt: string;
};

export type HookExecuteInput = {
  hookType: string;
  projectId?: string;
  contextJson: string;
};

export type HookActionResultRecord = {
  actionType: string;
  success: boolean;
  command?: string | null;
  exitCode?: number | null;
  output?: string | null;
  error?: string | null;
  additionalContext?: string | null;
};

export type HookExecuteResult = {
  success: boolean;
  results: HookActionResultRecord[];
  executedActions: number;
  skippedActions: number;
  softSignal?: boolean | null;
  blocked?: boolean | null;
  blockMessage?: string | null;
  denied?: boolean | null;
  denyMessage?: string | null;
  requiresDecision?: boolean | null;
  decisionMessage?: string | null;
  continueSignal?: boolean | null;
  continueMessage?: string | null;
};

export type McpServerConfigRecord = Omit<McpServerConfigInput, "timeoutMs"> & {
  id: string;
  timeoutMs: number | null;
  updatedAt: string;
};

export type ProjectMcpServerConfigRecord = Omit<
  McpServerConfigInput,
  "timeoutMs"
> & {
  timeoutMs: number | null;
  updatedAt: string;
};

export type SubAgentConfigInput = {
  agentId: string;
  name: string;
  description: string;
  systemPrompt: string;
  toolsJson: string;
  configProfile: string;
  model: string;
  builtin: boolean;
  sortOrder: number;
  source: string;
  /** 项目 ID；缺省/空表示全局子代理，指定后为项目级子代理。 */
  projectId?: string;
};

export type SubAgentConfigRecord = SubAgentConfigInput & {
  id: string;
  updatedAt: string;
  /** 项目 ID，空字符串表示全局子代理。 */
  projectId: string;
};

export type SensitiveCommandConfigInput = {
  commandId: string;
  pattern: string;
  description: string;
  enabled: boolean;
  isPreset: boolean;
  sortOrder: number;
  source: string;
};

export type SensitiveCommandConfigRecord = SensitiveCommandConfigInput & {
  id: string;
  updatedAt: string;
};

export type ProjectSensitiveCommandConfigInput = {
  commandId: string;
  pattern: string;
  description: string;
  enabled: boolean;
  sortOrder: number;
};

export type ProjectSensitiveCommandConfigRecord =
  ProjectSensitiveCommandConfigInput & {
    inherited: boolean;
    globalEnabled: boolean;
    isPreset: boolean;
    source: string;
  };

/** 敏感操作预检查结果：令牌绑定的操作主体、主体类别与命中项。 */
export type SensitiveOperationCheckRecord = {
  subject: string;
  /** command = 会被执行的命令文本；config = 写入会被执行的配置；
   *  protected = 修改敏感规则本身（每次都需用户确认）。 */
  kind: "command" | "config" | "protected";
  matches: Array<{
    commandId: string;
    pattern: string;
    description: string;
    /** 主体文本中的命中区间（UTF-16 偏移），用于高亮关键字。 */
    ranges: Array<{ start: number; end: number }>;
    /** 命中来自间接执行的脚本时，该脚本的路径。 */
    sourcePath?: string;
    /** 命中来自间接执行的脚本时，命中位置附近的片段（带行号）。 */
    sourceExcerpt?: string;
  }>;
};

/** 决策模型对一条命中敏感规则的命令的判定结果。 */
export type SensitiveCommandDecisionRecord = {
  /** true = 判定可以直接放行。 */
  allow: boolean;
  /** 判定理由的分类 key，由渲染层本地化展示。 */
  reason: string;
  /** 模型对判定的置信度（0-1）。 */
  confidence: number;
  /** 风险等级 key（low / medium / high）；provider 未给出时为空，不参与放行判定。 */
  severity?: string | null;
  /** 风险 score 原值（档位概率加权平均），仅展示与日志。 */
  severityScore?: number | null;
  /** 决策模型托管：判定直接生效，不再弹拦截提示。 */
  delegate: boolean;
  /** 托管下判定拒绝时转人工确认（已与 delegate 合并：托管关闭时恒为 false）。 */
  askOnDeny: boolean;
  /** 参与判定的决策模型名称。 */
  modelName: string;
  /** 本次判定是否开启了会话上下文开关。 */
  contextEnabled?: boolean;
  /** 实际发送给决策模型的会话消息条数。 */
  contextMessages?: number;
  /** 会话上下文超出预算被截断（判定依据不完整）。 */
  contextTruncated?: boolean;
  /** 开关打开但没有可用上下文，按无上下文判定。 */
  contextEmpty?: boolean;
  /** 偏好学习：本次判定附带的相似历史选择条数。 */
  preferenceRecords?: number;
  /** 决策模型不可用（未选择 / 已停用 / 配置不完整 / 请求失败）的原因；此时回退人工确认。 */
  error?: string | null;
};

/** 待检测的决策模型（字段与 decision_models 表条目一致）。 */
export type DecisionModelTestInput = {
  requestOptions?: AuxiliaryRequestOptions;
  id: string;
  baseUrl: string;
  baseUrlMode: string;
  provider: string;
  apiKey: string;
  model: string;
  proxyId?: string;
};

/** 待检测的嵌入模型配置（dimensions 为 0 表示不指定维度）。 */
export type EmbeddingTestInput = {
  requestOptions?: AuxiliaryRequestOptions;
  id: string;
  embeddingType: string;
  modelName: string;
  baseUrl: string;
  apiKey: string;
  dimensions: number;
  proxyId?: string;
};

/** 待检测的重排模型配置。 */
export type RerankingTestInput = {
  requestOptions?: AuxiliaryRequestOptions;
  id: string;
  modelName: string;
  baseUrl: string;
  apiKey: string;
  proxyId?: string;
};

/** 一次模型连接自检的结果（持久化，重启后仍可查看）。 */
export type ModelConnectionTestResult = {
  /** 决策 / 嵌入 / 重排模型的条目 id。 */
  targetId: string;
  ok: boolean;
  httpStatus?: number | null;
  latencyMs: number;
  endpoint: string;
  model: string;
  /** 嵌入：实际返回的向量维度。 */
  dimension?: number | null;
  /** 嵌入：配置的向量维度。 */
  expectedDimension?: number | null;
  error?: string | null;
  /** 检测时间（Unix 毫秒）。 */
  testedAt: number;
};

/** 三类模型最近一次连接自检的结果（均按条目 id 区分）。 */
export type ModelHealthSnapshot = {
  decision: ModelConnectionTestResult[];
  embeddingModels: ModelConnectionTestResult[];
  rerankingModels: ModelConnectionTestResult[];
};

/** 嵌入模型（embedding_models 表）。 */
export type EmbeddingModelEntry = {
  requestOptions?: AuxiliaryRequestOptions;
  id: string;
  name: string;
  embeddingType: string;
  modelName: string;
  baseUrl: string;
  apiKey: string;
  dimensions: number;
  contextLength: number;
  enabled: boolean;
};

/** 重排模型（reranking_models 表）。 */
export type RerankingModelEntry = {
  requestOptions?: AuxiliaryRequestOptions;
  id: string;
  name: string;
  modelName: string;
  baseUrl: string;
  apiKey: string;
  contextLength: number;
  enabled: boolean;
};

/** 决策模型（decision_models 表）。 */
export type DecisionModelEntry = {
  requestOptions?: AuxiliaryRequestOptions;
  id: string;
  name: string;
  provider: string;
  baseUrl: string;
  baseUrlMode: string;
  model: string;
  apiKey: string;
  enabled: boolean;
};

export type RegisteredModelKind = "embedding" | "reranking" | "decision";

/** 删除模型的结果；clearedReferences 为被清空的引用（如 codebase.embeddingModelId）。 */
export type ModelDeleteResult = {
  deleted: boolean;
  clearedReferences: string[];
};

export type Model = {
  id: string;
  object: string;
  created: number;
  ownedBy: string;
  /** 模型上下文窗口（tokens）：渠道模型清单返回时填充。 */
  contextLength?: number | null;
  /** 单次请求的最大输出 tokens。 */
  maxOutputTokens?: number | null;
};

/** 单个模型的上下文 / 输出上限；字段为 null 表示该来源没有提供。 */
export type ModelLimits = {
  contextLength: number | null;
  maxOutputTokens: number | null;
};
export type ApiModelsConfig = {
  requestOptions?: AuxiliaryRequestOptions;
  baseUrl: string;
  baseUrlMode: string;
  apiKey: string;
  requestMethod: string;
  customHeaderSchemeId: string;
  /** 渠道的原始 configJson：OAuth 渠道（codex 等）据此走订阅账号的模型列表接口。 */
  configJson?: string;
  /** 已保存档案的名称：OAuth 档案据此由主进程读取库内最新 token（不信任渲染层快照）。 */
  profileName?: string;
};

export type ChatConversationRecord = {
  conversationId: string;
  title: string;
  summary: string;
  lastMessagePreview: string;
  messageCount: number;
  model: string;
  apiProfileName: string;
  status: string;
  directoryId: string;
  forkedFromConversationId: string;
  forkMessageCount: number;
  conversationType: string;
  parentConversationId: string;
  subAgentId: string;
  subAgentName: string;
  subAgentStatus: string;
  subAgentError: string;
  createdAt: string;
  updatedAt: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  totalDurationMs: number;
  /** 最近一次 AI run 的累计用量与墙钟总耗时（run 摘要条回显用）。 */
  runInputTokens: number;
  runOutputTokens: number;
  runCacheCreationInputTokens: number;
  runCacheReadInputTokens: number;
  lastRunDurationMs: number;
  /** 会话累计 TTFT 总和（ms）与产生 TTFT 的请求数。 */
  runTtftSumMs: number;
  runRequestCount: number;
};

export type ChatConversationPage = {
  items: ChatConversationRecord[];
  total: number;
};

export type ConversationSearchResult = {
  conversationId: string;
  title: string;
  summary: string;
  lastMessagePreview: string;
  messageCount: number;
  model: string;
  status: string;
  directoryId: string;
  forkedFromConversationId: string;
  forkMessageCount: number;
  createdAt: string;
  updatedAt: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  matchedContent: string;
};

export type StreamInterruptionReason =
  | "unexpected_eof"
  | "read_error"
  | "idle_timeout"
  | "explicit_incomplete"
  | "output_limit"
  | "empty_response";

export type StreamRecoveryOutcome =
  "partial_threshold" | "retry_exhausted" | "non_retriable";

/** 失败终态分类（Rust 侧统一给出，仅 `status=error` 时存在）。 */
export type ResponseFailureKind = "timeout" | "provider_error";

export type ChatMessageRecord = {
  id: string;
  role: string;
  origin: MessageOrigin;
  content: string;
  thinking: string;
  /** Thinking-phase duration (ms) recorded for this assistant message. */
  thinkingDurationMs: number;
  /** Thinking-only token count recorded for this assistant message. */
  thinkingTokenCount: number;
  status: string;
  model: string;
  responseId: string;
  checkpointId: string;
  contentBlocksJson: string;
  toolCallsJson: string;
  /** 按工具调用 id 索引的纠错状态 JSON（`{}` 表示没有纠错记录），用于
   *  重启后重建纠错树。 */
  toolCorrectionsJson: string;
  interruptionReason?: StreamInterruptionReason | null;
  recoveryOutcome?: StreamRecoveryOutcome | null;
  /** Redacted provider diagnostic, separate from generated content. */
  failureReason?: string | null;
  /** Token usage of the API request that produced this assistant message
   *  (zero for user/tool rows and rows persisted before schema v46). */
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  /** 自动重试次数（0 表示未重试）。空响应重试耗尽时据此在重载后仍显示
   *  「重试已耗尽 (N)」。 */
  retryAttempts: number;
  /** 最后一次自动重试的上游错误文本（未重试为空串）。 */
  retryError: string;
  createdAt: string;
};

export type ChatMessagePage = {
  items: ChatMessageRecord[];
  total: number;
  hasMore: boolean;
  checkpointIds: string[];
};

/** 图像管理系统（生成图片图库）记录 */
export type ImageLibraryRecord = {
  id: string;
  relativePath: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  prompt: string;
  model: string;
  provider: string;
  createdAt: string;
  /** 所属相册 id；null = 未分类 */
  albumId: string | null;
  profileLabel?: string | null;
  profileRevision?: number | null;
  hasWorkflowSnapshot?: boolean;
  /** 媒体类型：image | video | audio */
  mediaKind?: string;
  /** 来源类型：mcp_imagegen | native_imagegen | code_interpreter | imported | chat_upload */
  sourceKind?: string;
  /** 音视频时长（毫秒） */
  durationMs?: number | null;
  /** 视频封面图相对路径 */
  posterPath?: string | null;
  /** 关联会话 id */
  conversationId?: string | null;
};

/** 图库相册记录 */
export type ImageAlbumRecord = {
  id: string;
  name: string;
  createdAt: string;
  /** 相册封面：最新一张图的图库相对路径（image/...）；空相册为 null */
  coverPath: string | null;
  /** 相册内图片数量 */
  imageCount: number;
};

/** 图库目录迁移进度 */
export type ImageLibraryMigrationProgress = {
  copied: number;
  total: number;
  done: boolean;
};

/** 历史原生生图 base64 迁移结果 */
export type LegacyNativeImageMigrationResult = {
  migratedImages: number;
  updatedMessages: number;
};

/** 可迁移的存储位置种类：checkpoint（检查点）| upload（上传图片） */
export type StorageLocationKind = "checkpoint" | "upload";

/** 存储位置迁移进度（与图库迁移结构一致） */
export type StorageMigrationProgress = {
  copied: number;
  total: number;
  done: boolean;
};

/** 可修复的数据库种类：runtime（运行库）| archive（归档库） */
export type DatabaseKind = "runtime" | "archive";

/** 数据库修复结果 */
export type DatabaseRepairResult = {
  /** 是否实际执行了数据恢复（true=检测到损坏并已恢复；false=数据库完好，仅完成压缩） */
  repaired: boolean;
  /** 修复过程描述（英文，供日志与诊断） */
  message: string;
};

/** 数据库空间优化结果 */
export type DatabaseOptimizeResult = {
  /** 本次 VACUUM + WAL 截断释放的磁盘字节数（无可回收空间时为 0） */
  bytesFreed: number;
};

/** 进程内存整理结果 */
export type MemoryOptimizeResult = {
  /** 本次优化前的常驻内存（字节；含 GC 前的测量值） */
  bytesBefore: number;
  /** 本次优化后的常驻内存（字节） */
  bytesAfter: number;
};

/** 进程资源占用快照条目（任务管理器面板；仅覆盖应用自身的进程树） */
export type ProcessSnapshotEntry = {
  pid: number;
  /** 父进程 id（进程树根节点为 0） */
  parentPid: number;
  /** 可执行文件名（不含路径） */
  name: string;
  /** 可执行文件完整路径；取不到时为空串 */
  exePath: string;
  /** CPU 占用百分比（按整机逻辑处理器数归一化，跑满全部核心 = 100；无基线时为 -1） */
  cpuPercent: number;
  /** 常驻内存 / 工作集（字节） */
  memoryBytes: number;
  threadCount: number;
};

/** bash 工具 detach 启动的后台任务（Rust 内存登记表；应用重启后不保留） */
export type DetachedTaskInfo = {
  /** 任务 id：bash 工具结果里的 taskId，用于 UI 定位 */
  id: string;
  pid: number;
  command: string;
  /** 模型写的命令说明（用户语言），可能为空串 */
  description: string;
  workingDirectory: string;
  /** 任务所属项目根；无法解析时为空串（任务管理器按此过滤） */
  projectRoot: string;
  /** 输出日志绝对路径（正斜杠形式） */
  logPath: string;
  /** 启动时刻（RFC3339） */
  startedAt: string;
  /** 退出时刻（RFC3339）；仍在运行时为 null（运行时长按此定格，不随当前时间累加） */
  endedAt: string | null;
  /** 发起该命令的会话 id；非会话内启动时为 null */
  sessionId: string | null;
  /** 进程是否仍在运行（每次查询实时探测） */
  alive: boolean;
};

/** 数据清理：可清理的分类 id（与 Rust 侧 cleanup 服务一一对应） */
export type CleanupCategoryId =
  | "checkpoints"
  | "upload"
  | "imageLibrary"
  | "backgrounds"
  | "pets"
  | "browserState"
  | "appLogs";

/** 数据清理：单个时间档位（早于 N 天）可清理的数据量 */
export type CleanupAgeBucket = {
  days: number;
  files: number;
  bytes: number;
};

/** 数据清理：单个分类的扫描结果 */
export type CleanupCategoryStats = {
  id: CleanupCategoryId;
  files: number;
  bytes: number;
  /** 与请求的 daysList 顺序一致：早于各天数档位可清理的数据量 */
  ageBuckets: CleanupAgeBucket[];
};

/** 数据备份：预估结果（只读取与哈希，不写入目标目录） */
export type BackupPlan = {
  /** 本次备份覆盖的源数据总字节数 */
  totalBytes: number;
  /** 预计需要新写入的块字节数 */
  pendingBytes: number;
  /** 预计需要新写入的块数量 */
  pendingChunks: number;
  /** 命中已有块、无需上传的数量 */
  reusedChunks: number;
  fileCount: number;
};

/** 数据备份：一次备份的执行结果 */
export type BackupCreateResult = {
  id: string;
  createdAtMs: number;
  totalBytes: number;
  uploadedBytes: number;
  uploadedChunks: number;
  reusedChunks: number;
  fileCount: number;
};

/** 数据备份：单份备份的摘要 */
export type BackupSummary = {
  id: string;
  createdAtMs: number;
  totalBytes: number;
  fileCount: number;
  appVersion: string;
};

/** 数据备份 / 恢复 / 删除任务进度（渲染进程按固定间隔轮询绘制进度条） */
export type BackupTaskProgress = {
  /** 是否有任务正在执行 */
  active: boolean;
  /** 任务类型：create（备份）| restore（恢复）| delete（删除备份）；空闲时为空字符串 */
  kind: string;
  /** 当前阶段：snapshot | collect | write | apply | remove | scan | reclaim | finalize | idle */
  phase: string;
  /** 已处理字节数 */
  processedBytes: number;
  /** 待处理总字节数（0 表示尚未统计，或任务只按文件数计量） */
  totalBytes: number;
  /** 已处理文件数（删除任务为已回收的块数） */
  processedFiles: number;
  /** 待处理文件总数（0 表示尚未统计；删除任务为待回收的块数） */
  totalFiles: number;
  /** 最近一段时间内实际写入 / 读取备份目标的平均速度（字节每秒） */
  bytesPerSecond: number;
};

/** 数据备份：应用退出或失败后留下的未完成任务（可继续或放弃） */
export type BackupPendingTask = {
  /** 任务类型：create（备份）| delete（删除备份） */
  kind: string;
  /** 备份：正在生成的备份 id；删除：正在删除的备份 id */
  backupId: string;
  /** 任务开始时的备份位置：local | r2 | cos | oss */
  targetKind: string;
  /** 本地备份目录（云端为空） */
  targetDir?: string | null;
  /** 任务开始时间（Unix 毫秒） */
  startedAtMs: number;
};

/** 数据备份：续跑结果（备份任务附带执行结果） */
export type BackupResumeResult = {
  kind: string;
  created?: BackupCreateResult | null;
};

/** 数据清理：一次扫描的完整结果 */
export type CleanupScanResult = {
  categories: CleanupCategoryStats[];
  totalFiles: number;
  totalBytes: number;
};

/** 数据清理：删除结果 */
export type CleanupDeleteResult = {
  deletedFiles: number;
  deletedBytes: number;
  /** 被整体移除的顶层条目数（文件或目录） */
  removedTargets: number;
  /** 删除失败的信息（最多 20 条） */
  errors: string[];
};

/** 孤儿项目数据：分类 id（与 Rust 侧 orphan_projects 服务一一对应） */
export type OrphanProjectCategoryId =
  | "conversations"
  | "archives"
  | "snapshots"
  | "memories"
  | "memos"
  | "scheduledTasks"
  | "reviews"
  | "metadata";

export type OrphanProjectCategoryStats = {
  id: OrphanProjectCategoryId;
  count: number;
  /** 会话类为消息数，定时任务为运行记录数 */
  detailCount: number;
  /** 仅快照统计磁盘占用 */
  bytes: number;
};

/** 已从项目列表移除、但仍有残留数据的项目 */
export type OrphanProjectGroup = {
  directoryId: string;
  kind: string;
  path: string;
  lastActivityAt: string;
  sampleTitles: string[];
  categories: OrphanProjectCategoryStats[];
};

export type OrphanProjectScanResult = {
  projects: OrphanProjectGroup[];
};

export type OrphanProjectDeleteTarget = {
  directoryId: string;
  categories: OrphanProjectCategoryId[];
};

export type OrphanProjectDeleteResult = {
  deletedItems: number;
  deletedBytes: number;
  errors: string[];
};

export type UserMessageSummary = {
  id: string;
  content: string;
  createdAt: string;
  isContextCompaction: boolean;
  /** 该轮用户消息创建时拍摄的文件检查点 id（未拍摄或旧数据为空串）。 */
  checkpointId: string;
};

export type MemoStatus = "pending" | "done";

export type MemoRecord = {
  id: string;
  memoId: string;
  content: string;
  status: MemoStatus;
  createdAt: string;
  updatedAt: string;
};

export type MemoPage = {
  items: MemoRecord[];
  total: number;
  hasMore: boolean;
};

export type MemoCountSummary = {
  total: number;
  pending: number;
  done: number;
};

export type {
  FileReviewAnnotationRecord,
  FileReviewTextAnchor,
} from "../../preload/types/fileReviewAnnotation";
import type { FileReviewAnnotationRecord } from "../../preload/types/fileReviewAnnotation";

export type DiffCommentSide = "old" | "new";

export type DiffReviewCommentRecord = {
  id: string;
  commentId: string;
  directoryId: string;
  filePath: string;
  side: DiffCommentSide;
  lineNumber: number;
  lineContent: string;
  content: string;
  createdAt: string;
  updatedAt: string;
};

// ---------------------------------------------------------------------------
// Project Memory（项目级持久记忆）
// ---------------------------------------------------------------------------

export type MemoryKind =
  "fact" | "decision" | "preference" | "pitfall" | "task_state";

export type MemoryStatus = "active" | "pending" | "archived";

export type MemorySource = "agent" | "auto" | "user";

export type MemoryRecord = {
  id: string;
  memoryId: string;
  directoryId: string;
  kind: MemoryKind | string;
  title: string;
  content: string;
  source: MemorySource | string;
  status: MemoryStatus | string;
  importance: number;
  sessionId: string;
  conversationId: string;
  /** 保存该记忆的 assistant response id（回滚清理锚点；旧数据为空串）。 */
  responseId: string;
  tags: string[];
  lastRecalledAt?: string;
  recallCount: number;
  createdAt: string;
  updatedAt: string;
};

export type MemoryPage = {
  items: MemoryRecord[];
  total: number;
  hasMore: boolean;
};

export type MemoryStats = {
  total: number;
  active: number;
  pending: number;
  archived: number;
  /** 当前项目的条目数（全部状态）；无项目上下文时为 0。 */
  projectTotal: number;
  /** 跨项目用户记忆条目数（不依赖当前项目）。 */
  globalTotal: number;
};

export type ScheduledTaskRunRecord = {
  /** ISO timestamp (UTC) when this run started. */
  runAt: string;
  /** "running" | "completed" | "error". */
  status: string;
  /** Elapsed milliseconds of the finished run. */
  durationMs?: number;
  /** Error message when status === "error". */
  error?: string;
};

/** Full task record persisted in SQLite (camelCase view of the napi struct). */
export type ScheduledTaskRecord = {
  id: string;
  directoryId: string;
  name: string;
  prompt: string;
  /** Serialized ScheduledTaskSchedule JSON. */
  scheduleJson: string;
  apiProfile?: string;
  basicModel?: string;
  model?: string;
  thinkingStrength?: string;
  status: string;
  paused: boolean;
  nextRunAt?: string;
  lastRunAt?: string;
  runCount: number;
  lastError?: string;
  /** Optional pre-script shell command executed before the AI Loop. */
  preScript?: string;
  /** Pre-script timeout in ms (default 60000, range 1000-300000). */
  preScriptTimeoutMs?: number;
  /** When true, a pre-script failure still proceeds to the AI Loop. */
  runOnScriptError?: boolean;
  /** How many times the pre-script skipped the AI Loop. */
  skipCount: number;
  /** ISO timestamp of the last skip, if any. */
  lastSkippedAt?: string;
  /** Reason from the last skip. */
  lastSkipReason?: string;
  /** 工作流定义 JSON（缺省 = 单提示词任务）。 */
  workflowJson?: string;
  /** 工作流运行状态 JSON。 */
  workflowRunJson?: string;
  createdAt: string;
  updatedAt: string;
  history: ScheduledTaskRunRecord[];
};

/** Write-side shape (same as ScheduledTaskRecord minus history). */
export type ScheduledTaskRecordInput = Omit<ScheduledTaskRecord, "history">;

export type ResponsesApiMessage = {
  role: "user" | "assistant" | "system" | "developer" | "tool";
  origin?: MessageOrigin;
  content: string;
  toolResultsJson?: string;
  /** Serialized assistant tool calls, replayed by stateless tool loops. */
  toolCallsJson?: string;
};

export type ResponsesApiRequest = {
  messages: ResponsesApiMessage[];
  model?: string;
  apiProfile?: string;
  conversationId?: string;
  previousResponseId?: string;
  directoryId?: string;
  /** Request-local analysis root, independent of directoryId's authorization scope. */
  analysisWorkspaceRoot?: string;
  checkpointId?: string;
  contextCompaction?: boolean;
  /** 与 contextCompaction 同时为 true：分层增量压缩（只折叠较早的消息区间）。 */
  contextFold?: boolean;
  /**
   * Internal auto-compaction resume mode: the compaction handoff is already
   * persisted as the latest `context_compaction` boundary, so `messages` is a
   * placeholder that must not be re-injected into the payload nor persisted
   * as normal user messages.
   */
  resumeAfterCompaction?: boolean;
  /** 异步压缩：交接式压缩成功后紧随边界落库的任务原文。 */
  compactionTailMessages?: ResponsesApiMessage[];
  /**
   * 重试失败回合（子代理「重试」）：该回合的请求消息已随失败回合落库，
   * `messages` 只作为上下文重发而不重复落库，末尾的失败助手行由本次响应替换；
   * 允许 `messages` 为空。
   */
  retryFailedResponse?: boolean;
  subAgentToolsJson?: string;
  subAgentSystemPrompt?: string;
  subAgentConfigProfile?: string;
  skipContext?: boolean;
  /**
   * Parse inline `@@image:` tags into multimodal blocks even with
   * `skipContext` (desktop pet btw chat). Omitted keeps the default: a
   * skip-context request treats image tags as plain text.
   */
  parseInlineImages?: boolean;
  /** Request-local system instruction (sub-agent execution policy). Never persisted. */
  internalRecoveryPrompt?: string;
  goalMode?: boolean;
  worktreeMode?: boolean;
  workflowMode?: boolean;
  swarmMode?: boolean;
  /** Explicit effective workspace execution root (e.g. worktree directory path). */
  executionWorkspaceRoot?: string;
  /** Selected or preselected worktree ID for the conversation. */
  worktreeId?: string;
  /** Per-request thinking strength override ("none" | "low" | "medium" |
   *  "high" | custom). Applied in-memory over the resolved profile's
   *  config_json; never mutates the stored profile. */
  thinkingStrength?: string;
  /** Per-request Responses Fast Mode tier ("off" | "fast" | "ultrafast");
   *  omitted follows the profile default. Must never be `null`: napi-rs object
   *  fields only treat `undefined` as absent. */
  responsesFastMode?: string;
  /**
   * Project ROLE.md content of an SSH (`ssh://`) workspace, resolved by the
   * main process via SSH (mirrors RoleEditorPanel's access path). Absent for
   * local workspaces — Rust reads the file itself.
   */
  remoteRoleContent?: string;
  remoteIncludeGlobalRules?: boolean;
  /** SSH project ROLE "override built-in prompt" switch (remote settings.json). */
  remoteOverrideBuiltinPrompt?: boolean;
  /**
   * Request-scoped MCP tool whitelist (JSON array of full tool names). Unlike
   * `subAgentToolsJson` this keeps normal (non sub-agent) semantics, and it
   * keeps its tools even when `skipContext` is set — used by the desktop pet's
   * stateless side channel (web search / file search / file read).
   */
  allowedToolsJson?: string;
  /** 会话级插件激活集合（`@@plugin` chip 的插件 id，JSON 数组）。 */
  pluginToolIdsJson?: string;
  /** Per-request Responses native tools override JSON. */
  responsesNativeToolsJson?: string;
};

export type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
};

export type ResponsesApiResult = {
  id: string;
  conversationId: string;
  content: string;
  thinking: string;
  model: string;
  status: string;
  toolCallsJson: string;
  tokenUsage: TokenUsage;
  persistedUserMessageIds: string[];
  /** 本次落库的助手消息 id（未落库为空串）。 */
  persistedAssistantMessageId?: string;
  interruptionReason?: StreamInterruptionReason | null;
  recoveryOutcome?: StreamRecoveryOutcome | null;
  /** 失败终态时上游给出的（已脱敏）原因 */
  failureReason?: string | null;
  /** 失败终态分类（仅 `status=error` 时存在）。 */
  failureKind?: ResponseFailureKind | (string & {}) | null;
  /** Serialized `NativeToolEventsSnapshot` JSON for this turn (if any). */
  nativeToolEventsJson?: string | null;
};

export type ManualToolExchangeRequest = {
  conversationId?: string;
  directoryId?: string;
  model?: string;
  apiProfile?: string;
  checkpointId?: string;
  messages: {
    role: "user" | "tool";
    origin?: MessageOrigin;
    content: string;
    toolResultsJson?: string;
  }[];
  toolCalls: { name: string; argumentsJson: string }[];
};

export type ResponsesApiStreamChunk = {
  contentDelta: string;
  thinkingDelta: string;
  content: string;
  thinking: string;
  retrying: boolean;
  retryAttempt?: number | null;
  retryError?: string | null;
  /** 本次重试前的退避时长（毫秒）。仅重试分片携带，供前端渲染倒计时。 */
  retryBackoffMs?: number | null;
  streamTokenCount: number;
  /** Cumulative thinking-only token count for the current iteration
   *  (subset of streamTokenCount). 0 while no thinking has streamed. */
  thinkingTokenCount: number;
  /** Milliseconds between the first and the most recent thinking delta of
   *  the current iteration. 0 while no thinking has streamed. */
  thinkingDurationMs: number;
  elapsedMs: number;
  ttftMs: number;
  /** External-vision textify progress event (JSON string). See preload types. */
  visionStatus?: string;
  /** Serialized `NativeToolEventsSnapshot` JSON emitted during streaming. */
  nativeToolEventsJson?: string | null;
};

export type McpToolDefinition = {
  name: string;
  description: string;
  inputSchemaJson: string;
};

export type McpToolStatus = McpToolDefinition & {
  enabled: boolean;
};

/** 远程 MCP 服务器 OAuth 授权的启动结果。 */
export type McpOAuthLoginStart = {
  sessionId: string;
  authUrl: string;
};

/** 远程 MCP 服务器 OAuth 授权会话状态。 */
export type McpOAuthLoginStatus = {
  status: "pending" | "success" | "error" | "cancelled";
  error?: string | null;
};

export type McpApiHeader = {
  name: string;
  value: string;
};

export type McpApiTestInput = {
  baseUrl: string;
  headersJson: string;
  specJson: string;
  endpointIndex: number;
  argumentsJson: string;
  timeoutMs?: number;
};

export type McpApiTestResult = {
  ok: boolean;
  error?: string | null;
  method: string;
  url: string;
  requestHeaders: McpApiHeader[];
  requestBody: string;
  status?: number | null;
  statusText: string;
  elapsedMs: number;
  responseHeaders: McpApiHeader[];
  contentType: string;
  body: string;
};

export type SkillDefinition = {
  id: string;
  name: string;
  description: string;
  /** `plugin` = 由工具插件 `skills` 贡献点提供，启停跟随插件。 */
  location: "project" | "global" | "plugin";
  /** `plugin:<pluginId>` = 插件技能。 */
  source: "snow" | "agents" | `plugin:${string}`;
  path: string;
  allowedTools?: string[];
  enabled: boolean;
};

export type ProjectSkillDefinition = Omit<SkillDefinition, "enabled"> & {
  defaultEnabled: boolean;
  enabled: boolean;
};

export type SkillInstallResult = {
  success: boolean;
  skillId: string;
  path: string;
  installedAt: string;
  commitSha?: string;
  error?: string;
};

export type SkillBatchInstallResult = {
  success: boolean;
  results: SkillInstallResult[];
  installedCount: number;
  totalCount: number;
  commitSha?: string;
  error?: string;
};

export type GithubSkillRecord = {
  id: string;
  name: string;
  description: string;
  location: string;
  sourceUrl: string;
  installedAt: string;
  commitSha?: string;
};

export type SkillUninstallResult = {
  success: boolean;
  skillId: string;
  message: string;
  error?: string;
};

export type McpProjectToolStatus = McpToolDefinition & {
  /** 有效启用态：全局未禁用且项目未禁用。 */
  enabled: boolean;
  /** 全局层是否启用；为 false 时项目层开关无法覆盖。 */
  globalEnabled: boolean;
};

export type McpProjectServerStatus = {
  id: string;
  name: string;
  source: "system" | "external" | "project";
  globalEnabled: boolean;
  enabled: boolean;
  tools: McpProjectToolStatus[];
  /** 延迟加载：工具 schema 不进请求上下文，由 toolSearch 按需注入。 */
  deferred: boolean;
  /** 工具尚未从缓存获得（需要后台发现）；仅快速列表会返回 true。 */
  toolsPending: boolean;
  error?: string;
};

/** 子代理白名单中当前不可用的工具及原因（Rust diagnoseSubAgentTools）。 */
export type SubAgentUnavailableTool = {
  name: string;
  reason: string;
};

export type BashStreamChunk = {
  stream:
    | "stdout"
    | "stderr"
    | "interactive_session"
    | "tool_execution"
    | "tool_execution_detachable"
    | "tool_phase"
    | "imagegen";
  data: string;
};

export type FileSearchAgentProgress = {
  round: number;
  tool: string;
  argsJson: string;
  resultPreview: string;
};

/** 仓库 Wiki 任务事件（status / page / activity）。 */
export type RepoWikiEvent = {
  projectPath: string;
  kind: string;
  status: string;
  phase: string;
  pageId?: string | null;
  pageStatus?: string | null;
  activityTool?: string | null;
  activityTarget?: string | null;
  error?: string | null;
  totalPages: number;
  donePages: number;
  failedPages: number;
};

export type RepoWikiStartOptions = {
  projectPath: string;
  projectName?: string;
  language: string;
  apiProfile?: string;
  model?: string;
  diagrams: boolean;
  retries: number;
};

export type RepoWikiSettingsOptions = {
  projectPath: string;
  language: string;
  apiProfile?: string;
  model?: string;
  diagrams: boolean;
  retries: number;
};

/** `git clone` 的实时进度：一条 stderr 进度行 + 解析出的百分比。 */
export type GitCloneProgress = {
  line: string;
  percent: number | null;
};

/** 批量删除会话的真实进度：阶段 + 已处理/总工作单元数（total=0 表示未定）。 */
export type ConversationDeleteProgress = {
  phase: string;
  done: number;
  total: number;
};

/** 会话图片级联删除的真实进度（已处理/待处理图片数）。 */
export type ConversationImageDeleteProgress = {
  done: number;
  total: number;
};

export type BrowserCommand = {
  operation: string;
  argsJson: string;
};

export type WebSearchCommand = {
  operation: string;
  argsJson: string;
};

export type RemoteWorkspaceCommand = {
  operation: string;
  argsJson: string;
};

export type BrowserCommandRequest = BrowserCommand & {
  commandId: string;
};

export type BrowserCommandResponse = {
  commandId: string;
  resultJson?: string;
  error?: string;
};

export type TerminalCommand = {
  operation: string;
  argsJson: string;
};

export type TerminalCommandRequest = TerminalCommand & {
  commandId: string;
};

export type TerminalCommandResponse = {
  commandId: string;
  resultJson?: string;
  error?: string;
};

export type UserQuestionCommand = {
  question: string;
  options: string[];
};

export type UserQuestionRequest = UserQuestionCommand & {
  questionId: string;
  interactionId: string;
};

export type UserQuestionResponse = {
  questionId: string;
  resultJson?: string;
  error?: string;
};

export type AppControlCommand = {
  action: string;
  payloadJson: string;
};

export type GitWorktreeInfo = {
  worktreeId: string;
  directoryId: string;
  repositoryPath: string;
  worktreePath: string;
  branchName: string | null;
  headOid: string;
  isDetached: boolean;
  isDirty: boolean;
  isValid: boolean;
};

export type ConversationWorktreeInfo = {
  conversationId: string;
  worktreeId: string;
  directoryId: string;
  repositoryPath: string;
  worktreePath: string;
  branchName: string | null;
  isValid: boolean;
};

export type GitFileStatus = {
  path: string;
  oldPath: string | null;
  indexStatus: string;
  workdirStatus: string;
  status: string;
};

export type GitStatusResult = {
  isRepo: boolean;
  currentBranch: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  files: GitFileStatus[];
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  /** True when the change list was truncated by the configured status limit. */
  statusLimitHit: boolean;
};

export type GitHeadInfo = {
  isRepo: boolean;
  currentBranch: string;
};

export type GitBranch = {
  name: string;
  isCurrent: boolean;
  isRemote: boolean;
  remoteName: string | null;
  upstream?: string | null;
  ahead?: number;
  behind?: number;
  isGone?: boolean;
  worktreePath?: string | null;
  /** 最近提交时间（iso-strict）。 */
  lastCommitDate?: string | null;
};

export type GitWorktree = {
  path: string;
  head: string;
  branch: string | null;
  isCurrent: boolean;
  isLocked: boolean;
  lockReason: string | null;
  isPrunable?: boolean;
};

export type GitDiffResult = {
  content: string;
  isBinary: boolean;
  /** git 命令失败时的错误消息（成功时为空字符串）。 */
  error: string;
};

export type GitStageResult = {
  success: boolean;
  message: string;
};

export type GitCommitResult = {
  success: boolean;
  message: string;
  hash: string | null;
};

export type GitPushPullResult = {
  success: boolean;
  message: string;
};

export type GitCheckoutResult = {
  success: boolean;
  message: string;
};

export type GitLogEntry = {
  hash: string;
  shortHash: string;
  author: string;
  email: string;
  date: string;
  message: string;
  body?: string | null;
  refs: string;
  parents: string[];
  /** 本次提交新增的行数（悬停时按需查询；首屏 log 不带 --shortstat，未查询前为 0）。 */
  additions: number;
  /** 本次提交删除的行数（悬停时按需查询）。 */
  deletions: number;
  /** 本次提交改动的文件数（悬停时按需查询）。 */
  filesChanged: number;
  /** 是否已推送到远端：被任一远端跟踪分支（refs/remotes/*）包含。 */
  pushed: boolean;
  /** 是否落后：在 upstream 上但 HEAD 尚未包含（未拉取）。 */
  behind: boolean;
};
export type GitCommitFile = {
  path: string;
  status: string;
};

/** 单个提交的改动统计（悬停提交卡片时按需查询）。 */
export type GitCommitStat = {
  filesChanged: number;
  additions: number;
  deletions: number;
};

export type GitRepoInfo = {
  path: string;
  name: string;
  currentBranch: string;
};

export type GitIdentity = {
  isRepo: boolean;
  repoPath: string;
  name: string;
  email: string;
  remoteUrl: string;
  hasIdentity: boolean;
  error: string | null;
};

export type GitRemoteInfo = {
  name: string;
  fetchUrl: string | null;
  pushUrl: string | null;
};

export type GitOperationState = {
  operation: string;
  detail: string | null;
  conflictedCount: number;
};

export type RebaseStep = {
  hash: string;
  action: string;
  message?: string | null;
};

export type GitStashEntry = {
  index: number;
  refName: string;
  message: string;
  branch: string | null;
  date: string | null;
};

export type GitTagInfo = {
  name: string;
  hash: string;
  isAnnotated: boolean;
  message: string | null;
  date: string | null;
  author: string | null;
};

export type GitFileDiffStat = {
  path: string;
  additions: number;
  deletions: number;
  staged: boolean;
};

export type GitFetchSummary = {
  success: boolean;
  message: string;
  updatedRefs: string[];
};

export type GitBranchDivergence = {
  name: string;
  ahead: number;
  behind: number;
};

export type GitBlameLine = {
  lineNumber: number;
  commitHash: string;
  shortHash: string;
  author: string;
  date: string | null;
  summary: string | null;
  content: string;
};

export type GitReflogEntry = {
  index: number;
  hash: string;
  shortHash: string;
  selector: string;
  action: string;
  date: string;
  message: string;
};

export type GitCommitSignature = {
  signed: boolean;
  status: string;
  signer: string | null;
  keyId: string | null;
};

export type DetectedTerminal = {
  name: string;
  path: string;
  family: string;
};

export type CheckpointChangeType = "added" | "modified" | "deleted";

export type CheckpointFileChange = {
  path: string;
  changeType: CheckpointChangeType;
};

/** 回滚链上单个文件的变更摘要（不含 diff 正文）。 */
export type CheckpointFileSummary = CheckpointFileChange & {
  isBinary: boolean;
  /** SSH 工作区中超过传输上限、未读取内容的文件：无行数统计、不提供明细。 */
  tooLarge: boolean;
  additions: number;
  deletions: number;
};

/** 单个文件 diff 明细的一页；按顺序拼接各页 content 即完整 unified diff。 */
export type CheckpointDiffPage = {
  isBinary: boolean;
  tooLarge: boolean;
  content: string;
  totalRows: number;
  nextRow: number;
  /** 内容版本：基线或当前文件变化后改变，调用方据此丢弃已加载的页。 */
  revision: string;
};

/** 检查点时间轴用的单个 manifest 条目（纯读 manifest JSON，不扫描工作树）。 */
export type CheckpointManifestEntryInfo = {
  path: string;
  /** "added" | "modified" | "deleted" | "pending"（捕获中断/进行中的待定条目） */
  changeType: string;
};

/** 单个检查点的 manifest 条目清单与类型统计。 */
export type CheckpointManifestEntriesResult = {
  checkpointId: string;
  entries: CheckpointManifestEntryInfo[];
  addedCount: number;
  modifiedCount: number;
  deletedCount: number;
  pendingCount: number;
};

/** 远控渲染进程桥的调用请求（Rust → Node，argsJson 为 JSON.stringify 后的参数数组）。 */
export type RemoteControlBridgeRequest = {
  action: string;
  argsJson: string;
};

/** 远控服务公网入口状态。 */
export type RemoteControlWanState = {
  enabled: boolean;
  localPort: number;
  publicOrigin: string;
  pairingUrl: string;
  /** 当前生效的公网令牌；公网入口未启动时为空串。 */
  token: string;
};

/** 远控服务状态快照（enabled 字段由 Node 侧按总开关补充）。 */
export type RemoteControlServerState = {
  running: boolean;
  host: string;
  port: number;
  token: string;
  generation: number;
  wan: RemoteControlWanState;
};

/** 远控服务启动参数（路径与端口由 Node 侧解析后传入）。 */
export type RemoteControlStartOptions = {
  host: string;
  port: number;
  token?: string;
  mobileDir: string;
  iconPath: string;
  wanPublicOrigin?: string;
  wanPort: number;
  /** 固定的公网令牌；省略时公网只接受一次性配对码。 */
  wanToken?: string;
};

/** 远控附件上下文（与消息发送时的会话 / 工作区绑定，防止跨会话串用）。 */
export type RemoteControlAttachmentContext = {
  /**
   * 未选择工作区 / 会话时省略字段。
   * 注意：napi 的 Option<String> 只接受 undefined，null 会触发类型转换错误。
   */
  directoryId?: string;
  conversationId?: string;
};

/** 解析后的远控附件（图片带 dataUrl，文件带磁盘路径；缺省字段省略）。 */
export type RemoteControlResolvedAttachment = {
  id: string;
  kind: "image" | "file";
  name: string;
  mimeType: string;
  size: number;
  dataUrl?: string;
  path?: string;
};

export type AppLockState = {
  enabled: boolean;
  hasPin: boolean;
  totpBound: boolean;
  remoteUnlock: boolean;
  delayMs: number;
  locked: boolean;
};

export type AppLockVerifyResult = {
  ok: boolean;
  retryAfterMs: number;
  remainingAttempts: number;
};

export type AppLockTotpBinding = {
  secret: string;
  otpauthUri: string;
};

export type NativeBridge = ImageGenerationNativeApi & {
  initializeAppStorage: () => Promise<AppStorageInfo>;
  subAgentRunCommand: (commandJson: string) => Promise<string>;

  /** 仅可信工作台 IPC 使用；普通 MCP 不接受来源标志。 */
  callComfyWorkbench: NativeBridge["callMcpTool"];
  readComfySnapshot: (imageId: string) => Promise<string>;
  readComfySnapshotReferences: (
    imageId: string,
    snapshotId: string,
  ) => Promise<string[]>;
  /** 路径只来自主进程的保存对话框，原始图不返回 JS。 */
  exportComfySnapshot: (imageId: string, destination: string) => Promise<void>;
  readComfyLayoutTemplate: (
    channelId: string,
    model: string,
    workflowHash: string,
  ) => Promise<string>;
  /** ComfyUI 原生直连：列出 ComfyUI 自己保存的画布工作流（JSON 字符串数组）。 */
  listComfyuiWorkflows: (baseUrl: string) => Promise<string>;
  /** ComfyUI 服务探测：只请求 `/system_stats`，返回连接状态（JSON 字符串）。 */
  checkComfyuiService: (baseUrl: string) => Promise<string>;
  /** ComfyUI 原生直连：拉取并转换成 API 格式 + 自动推导 paramMap（JSON 字符串）。 */
  convertComfyuiWorkflow: (baseUrl: string, name: string) => Promise<string>;
  /** ComfyUI 原生直连：推导参数映射 + 完整输入契约（JSON 字符串）。 */
  describeComfyuiWorkflow: (
    path: string,
    baseUrl?: string,
    paramMapJson?: string,
    agentControlsJson?: string,
    taskContractJson?: string,
  ) => Promise<string>;

  getSystemSettingValue: (settingCode: string) => Promise<string | null>;
  /** 通过指定代理探测出口 IP（Rust 侧发起异步请求，不阻塞主进程）。 */
  testProxy: (input: ProxyProbeInput) => Promise<ProxyProbeResult>;
  setSystemSetting: (
    settingName: string,
    settingCode: string,
    settingValue: string,
  ) => Promise<void>;
  deleteSystemSetting: (settingCode: string) => Promise<void>;
  getAppLockState: () => Promise<AppLockState>;
  setAppLockDelay: (delayMs: number) => Promise<void>;
  setAppLockRemoteUnlock: (enabled: boolean) => Promise<void>;
  beginAppLockTotpBinding: () => Promise<AppLockTotpBinding>;
  confirmAppLockTotpBinding: (
    secret: string,
    code: string,
    verification: string,
  ) => Promise<boolean>;
  clearAppLockTotp: (code: string) => Promise<AppLockVerifyResult>;
  enableAppLock: (pin: string) => Promise<void>;
  changeAppLockPin: (
    verification: string,
    newPin: string,
  ) => Promise<AppLockVerifyResult>;
  disableAppLock: (verification: string) => Promise<AppLockVerifyResult>;
  verifyAppLockPin: (pin: string) => Promise<AppLockVerifyResult>;
  verifyAppLockTotp: (code: string) => Promise<AppLockVerifyResult>;
  setAppLockLocked: (locked: boolean) => Promise<void>;
  getYoloMode: () => Promise<boolean>;
  setYoloMode: (enabled: boolean) => Promise<void>;
  getLiteMode: () => Promise<boolean>;
  setLiteMode: (enabled: boolean) => Promise<void>;
  getAutoFormat: () => Promise<boolean>;
  setAutoFormat: (enabled: boolean) => Promise<void>;
  getToolCorrection: () => Promise<boolean>;
  setToolCorrection: (enabled: boolean) => Promise<void>;
  getContextFold: () => Promise<boolean>;
  setContextFold: (enabled: boolean) => Promise<void>;
  /** 退出前落盘尚未执行的延迟自动格式化。 */
  flushPendingFileFormats: () => Promise<void>;
  getConversationModes: (
    conversationId: string,
  ) => Promise<ConversationModesResult>;
  setConversationModes: (
    conversationId: string,
    goalMode: boolean | null,
    worktreeMode: boolean | null,
    workflowMode: boolean | null,
    goalModeTokenBudget: number | null,
    swarmMode: boolean | null,
  ) => Promise<void>;
  publishSwarmBoardPost: (
    conversationId: string,
    content: string,
    topic: string | undefined,
  ) => Promise<SwarmBoardPost>;
  listSwarmBoardPosts: (
    conversationId: string,
    afterId: number | undefined,
    limit: number | undefined,
  ) => Promise<SwarmBoardPost[]>;
  deleteSwarmBoardPost: (
    conversationId: string,
    postId: number,
  ) => Promise<void>;
  createWorkflowNodeSession: (
    conversationId: string,
    parentConversationId: string,
    flowId: string,
    flowCheckpointId: string,
    nodeId: string,
    nodeName: string,
    directoryId: string,
    apiProfileName: string,
    model: string,
  ) => Promise<void>;
  updateWorkflowNodeSession: (
    conversationId: string,
    runStatus: string,
    errorMessage: string,
    handoffContent: string,
  ) => Promise<void>;
  updateWorkflowNodeHandoff: (
    conversationId: string,
    handoffContent: string,
  ) => Promise<void>;
  listWorkflowNodeSessions: (
    parentConversationId: string,
  ) => Promise<WorkflowNodeSessionRecord[]>;
  listWorkflowNodeSessionsByParents: (
    parentConversationIds: string[],
  ) => Promise<Record<string, ChatConversationRecord[]>>;
  getWorkflowNodeSession: (
    conversationId: string,
  ) => Promise<WorkflowNodeSessionRecord | null>;
  upsertWorkflowRun: (
    parentConversationId: string,
    flowId: string,
    runStatus: string,
    currentNodeIndex: number,
    lastHandoff: string,
    totalTokens: number,
    flowCheckpointId: string,
    directoryId: string,
    errorMessage: string,
  ) => Promise<void>;
  getWorkflowRun: (
    parentConversationId: string,
    flowId: string,
  ) => Promise<WorkflowRunRecord | null>;
  upsertWorkflowCanvas: (
    parentConversationId: string,
    interactionId: string,
    canvasJson: string,
  ) => Promise<void>;
  getWorkflowCanvas: (
    parentConversationId: string,
    interactionId: string,
  ) => Promise<WorkflowCanvasRecord | null>;
  validateWorkflowGraph: (
    nodesJson: string,
    edgesJson: string,
  ) => Promise<WorkflowGraphValidationResult>;
  getConversationRuntimeConfig: (
    conversationId: string,
  ) => Promise<ConversationRuntimeConfig>;
  setConversationRuntimeConfig: (
    conversationId: string,
    thinkingStrength: string | null,
    responsesFastMode: string | null,
  ) => Promise<void>;
  setConversationRunStats: (
    conversationId: string,
    runInputTokens: number,
    runOutputTokens: number,
    runCacheCreationInputTokens: number,
    runCacheReadInputTokens: number,
    lastRunDurationMs: number,
    runTtftSumMs: number,
    runRequestCount: number,
  ) => Promise<void>;
  resetConversationRunStats: (conversationId: string) => Promise<void>;
  getRequestLogging: () => Promise<boolean>;
  setRequestLogging: (enabled: boolean) => Promise<void>;
  getRequestLoggingExpiry: () => Promise<number>;
  setRequestLoggingExpiry: (expiresAtMs: number) => Promise<void>;
  getPrivacySettings: () => Promise<PrivacySettings>;
  setPrivacySettings: (settings: PrivacySettings) => Promise<void>;
  listPrivacyRules: () => Promise<PrivacyRuleInfo[]>;
  savePrivacyCustomRules: (content: string) => Promise<PrivacyCustomRule[]>;
  previewPrivacyMask: (
    sample: string,
    disabledRules: string[],
    customRules: PrivacyCustomRule[],
    allowlist?: string[],
    words?: PrivacyWord[],
  ) => Promise<string>;
  getThemeSettings: () => Promise<ThemeSettings>;
  setThemeSettings: (settings: ThemeSettings) => Promise<void>;
  getKeyboardShortcutsSettings: () => Promise<KeyboardShortcutsSettings>;
  setKeyboardShortcutsSettings: (
    settings: KeyboardShortcutsSettings,
  ) => Promise<void>;
  saveThemeBackgroundImage: (sourcePath: string) => Promise<string>;
  deleteThemeBackgroundImage: (imagePath: string) => Promise<void>;
  saveThemeStreamCursorSvg: (sourcePath: string) => Promise<string>;
  saveThemeStreamCursorImage: (sourcePath: string) => Promise<string>;
  saveThemeStreamCursorScript: (sourcePath: string) => Promise<string>;
  readThemeStreamCursorScript: (scriptPath: string) => Promise<string>;
  deleteThemeStreamCursorSvg: (svgPath: string) => Promise<void>;
  saveThemeChatAvatar: (sourcePath: string) => Promise<string>;
  deleteThemeChatAvatar: (avatarPath: string) => Promise<void>;
  getCodebaseProjectScopeSettings: (
    projectId: string,
  ) => Promise<CodebaseProjectScopeSettings>;
  setCodebaseProjectEnabled: (
    projectId: string,
    enabled: boolean,
  ) => Promise<void>;
  setCodebaseProjectAgentReview: (
    projectId: string,
    enabled: boolean,
  ) => Promise<void>;
  setCodebaseProjectReranking: (
    projectId: string,
    enabled: boolean,
  ) => Promise<void>;
  checkProjectHasGitignore: (projectId: string) => Promise<boolean>;
  checkProjectIsRemote: (projectId: string) => Promise<boolean>;
  startCodebaseEmbedding: (
    projectId: string,
    sessionId: string,
    onProgress: (progress: CodebaseEmbedProgress) => void,
  ) => Promise<void>;
  pauseCodebaseEmbedding: (sessionId: string) => Promise<boolean>;
  resumeCodebaseEmbedding: (sessionId: string) => Promise<boolean>;
  cancelCodebaseEmbedding: (sessionId: string) => Promise<boolean>;
  isCodebaseEmbeddingActive: (projectId: string) => Promise<boolean>;
  getCodebaseIndexStats: (projectId: string) => Promise<CodebaseIndexStats>;
  listCodebaseIndexedFiles: (
    projectId: string,
    page: number,
    pageSize: number,
  ) => Promise<CodebaseIndexedFilePage>;
  getCodebaseSphereLayout: (
    projectId: string,
    limit: number,
  ) => Promise<CodebaseSphereLayout>;
  clearCodebaseIndex: (projectId: string) => Promise<void>;
  startCodebaseWatch: (
    projectId: string,
    projectPath: string,
    onChange: (projectId: string) => void,
  ) => void;
  stopCodebaseWatch: (projectId: string) => void;
  cancelCodebaseSync: (projectId: string) => Promise<boolean>;
  syncCodebaseChanges: (
    projectId: string,
    onProgress: (progress: CodebaseSyncProgress) => void,
  ) => Promise<CodebaseSyncResult>;
  previewCodebaseScan: (projectId: string) => Promise<CodebaseScanPreview>;
  getResumableCodebaseSessions: (
    projectId: string,
  ) => Promise<ResumableCodebaseSession[]>;
  discardResumableCodebaseSession: (sessionId: string) => Promise<void>;
  getLastCodebaseEmbedFailure: (
    projectId: string,
  ) => Promise<CodebaseEmbedFailure | null>;
  listToolApprovalProjectApprovedTools: (
    projectId: string,
  ) => Promise<string[]>;
  setToolApprovalProjectToolApproved: (
    projectId: string,
    toolName: string,
    approved: boolean,
  ) => Promise<void>;
  setToolApprovalProjectToolsApproved: (
    projectId: string,
    toolNames: string[],
    approved: boolean,
  ) => Promise<void>;
  getAlwaysApprovedTools: () => Promise<string[]>;
  setAlwaysApprovedTools: (tools: string[]) => Promise<void>;
  listReadonlyTools: () => Promise<string[]>;
  /** 单工具 + action 的只读动作表（JSON 字符串，工具名 -> 只读 action 列表）。 */
  listToolReadonlyActions: () => string;
  listOAuthProviders: () => Promise<OAuthProviderInfo[]>;
  startOAuthLogin: (
    provider: string,
    advancedModel?: string,
    basicModel?: string,
    serverUrl?: string,
  ) => Promise<OAuthLoginStart>;
  getOAuthLoginStatus: (sessionId: string) => Promise<OAuthLoginStatus | null>;
  /** Snow AI Router：按选中的分组渠道创建/复用密钥并写入本地档案。 */
  finalizeSnowRouterLogin: (
    sessionId: string,
    groups: string[],
  ) => Promise<OAuthLoginStatus>;
  submitOAuthCallback: (
    sessionId: string,
    callbackUrl: string,
  ) => Promise<OAuthLoginStatus>;
  /** 自定义面板自行取得令牌后提交（tokens 为 JSON 字符串）。 */
  submitOAuthLoginTokens: (
    sessionId: string,
    tokensJson: string,
  ) => Promise<OAuthLoginStatus>;
  cancelOAuthLogin: (sessionId: string) => Promise<boolean>;
  /** 注册 OAuth 插件宿主回调：Rust 以 JSON 消息调用插件钩子。 */
  setOAuthPluginHandler: (
    handler: ((message: string) => Promise<string>) | null,
  ) => void;
  /** 推送当前启用的插件 provider 声明（JSON 数组），返回生效数量。 */
  setOAuthPluginProviders: (specsJson: string) => number;
  /** OAuth 插件钩子：创建 / 更新自定义请求头方案（JSON 入参，返回 JSON）。 */
  upsertOAuthPluginHeaderScheme: (payloadJson: string) => Promise<string>;
  /** OAuth 插件钩子：把请求头方案绑定到插件档案（JSON 入参）。 */
  bindOAuthPluginHeaderScheme: (payloadJson: string) => Promise<void>;
  /** OAuth 插件钩子：删除自定义请求头方案。 */
  deleteOAuthPluginHeaderScheme: (schemeId: string) => Promise<boolean>;
  /** OAuth 插件 fetch 钩子的流式正文：推入一块字节，返回 false 表示通道已关闭。 */
  pushOAuthPluginStreamChunk: (streamId: number, chunk: Buffer) => boolean;
  /** OAuth 插件 fetch 钩子的流式正文结束（正常读完或读取出错）。 */
  endOAuthPluginStream: (streamId: number) => boolean;
  /** 注册插件 WebSocket 事件回调；事件为 JSON 字符串（open / message / error / close）。 */
  setPluginWsHandler: (handler: ((eventJson: string) => void) | null) => void;
  /** 打开插件 WebSocket（同步返回连接 id，握手在 Rust 异步任务中完成）。 */
  pluginWsOpen: (optionsJson: string) => number;
  /** 发送一条文本帧；连接不存在、已关闭或队列满时返回 false。 */
  pluginWsSend: (id: number, text: string) => boolean;
  /** 发送一条二进制帧（入参为 base64）；解码失败、超限、连接不存在或队列满时返回 false。 */
  pluginWsSendBinary: (id: number, base64: string) => boolean;
  /** 请求关闭连接；返回 true 表示关闭请求已投递。 */
  pluginWsClose: (id: number, code: number, reason: string) => boolean;
  getOAuthQuota: (profileName: string) => Promise<OAuthQuotaSnapshot>;
  listApiConfigs: () => Promise<ApiConfigRecord[]>;
  uploadChatVideo: (
    input: ChatVideoUploadInput,
  ) => Promise<ChatVideoUploadResult>;
  cancelChatVideoUpload: (uploadId: string) => Promise<boolean>;
  /** 重试错误分类默认关键词（JSON 字符串，单一来源在 Rust api::retry）。 */
  getRetryDefaults: () => Promise<string>;
  upsertApiConfig: (config: ApiConfigInput) => Promise<void>;
  deleteApiConfig: (profileName: string) => Promise<void>;
  /** 按给定档案名顺序重写展示排序（拖拽 / 上移下移）。 */
  reorderApiConfigs: (orderedProfileNames: string[]) => Promise<void>;
  exportApiConfigs: (profileNames: string[]) => Promise<ApiConfigExportResult>;
  inspectApiConfigImport: (
    payloadJson: string,
  ) => Promise<ApiConfigImportPreview>;
  importApiConfigs: (
    payloadJson: string,
    conflictStrategy: string,
  ) => Promise<ApiConfigImportOutcome>;
  listSystemPrompts: () => Promise<SystemPromptItemRecord[]>;
  upsertSystemPrompt: (item: SystemPromptItemInput) => Promise<void>;
  deleteSystemPrompt: (promptId: string) => Promise<void>;
  exportSystemPrompts: () => Promise<ConfigListExportResult>;
  inspectSystemPromptImport: (
    payloadJson: string,
  ) => Promise<ConfigListImportPreview>;
  importSystemPrompts: (
    payloadJson: string,
    conflictStrategy: string,
  ) => Promise<ConfigListImportOutcome>;
  listCustomHeaderSchemes: () => Promise<CustomHeaderSchemeRecord[]>;
  upsertCustomHeaderScheme: (item: CustomHeaderSchemeInput) => Promise<void>;
  deleteCustomHeaderScheme: (schemeId: string) => Promise<void>;
  exportCustomHeaderSchemes: () => Promise<ConfigListExportResult>;
  inspectCustomHeaderImport: (
    payloadJson: string,
  ) => Promise<ConfigListImportPreview>;
  importCustomHeaderSchemes: (
    payloadJson: string,
    conflictStrategy: string,
  ) => Promise<ConfigListImportOutcome>;
  listCustomCommands: (projectId?: string) => Promise<CustomCommandRecord[]>;
  upsertCustomCommand: (item: CustomCommandInput) => Promise<void>;
  deleteCustomCommand: (commandId: string) => Promise<void>;
  listWorkspaceDirectories: () => Promise<WorkspaceDirectoryRecord[]>;
  upsertWorkspaceDirectory: (item: WorkspaceDirectoryInput) => Promise<void>;
  activateWorkspaceDirectory: (directoryId: string) => Promise<void>;
  listInstalledIdes: () => Promise<IdeInfo[]>;
  openInIde: (ideId: string, projectPath: string) => Promise<void>;
  reorderWorkspaceDirectories: (
    items: WorkspaceDirectoryInput[],
  ) => Promise<void>;
  deleteWorkspaceDirectory: (
    directoryId: string,
    deleteLocalFiles?: boolean,
  ) => Promise<void>;
  getWorkspaceGitState: (path: string) => Promise<WorkspaceGitState>;
  initWorkspaceGitRepository: (path: string) => Promise<void>;
  verifyWorkspaceDirectory: (
    directoryId: string,
  ) => Promise<WorkspaceDirectoryVerifyReport>;
  verifyAllWorkspaceDirectories: () => Promise<
    WorkspaceDirectoryVerifyReport[]
  >;
  relinkWorkspaceDirectory: (
    oldDirectoryId: string,
    newPath: string,
    dryRun?: boolean,
  ) => Promise<WorkspaceRelinkReport>;
  undoWorkspaceDirectoryRelink: (
    relinkId: string,
  ) => Promise<WorkspaceRelinkReport>;
  listWorkspaceDirectoryRelinks: (
    directoryId: string,
    limit?: number,
  ) => Promise<WorkspaceRelinkRecord[]>;
  listProjectCollections: () => Promise<ProjectCollectionRecord[]>;
  createProjectCollection: (
    name: string,
    memberDirectoryIds?: string[],
  ) => Promise<void>;
  updateProjectCollectionColor: (
    collectionId: string,
    color: string,
  ) => Promise<void>;
  setProjectCollectionMemberLinked: (
    collectionId: string,
    directoryId: string,
    linked: boolean,
  ) => Promise<void>;
  renameProjectCollection: (
    collectionId: string,
    name: string,
  ) => Promise<void>;
  deleteProjectCollection: (collectionId: string) => Promise<void>;
  reorderProjectCollectionMembers: (
    collectionId: string,
    orderedMemberIds: string[],
  ) => Promise<void>;
  reorderProjectCollections: (orderedCollectionIds: string[]) => Promise<void>;
  moveProjectToCollection: (
    targetCollectionId: string,
    directoryId: string,
    orderedMemberIds: string[],
  ) => Promise<void>;
  removeProjectFromAllCollections: (directoryId: string) => Promise<void>;
  removeProjectFromCollection: (
    collectionId: string,
    directoryId: string,
  ) => Promise<void>;
  listRemoteDrafts: (
    workspaceId: string,
    profileId?: string,
  ) => Promise<RemoteDraftRecord[]>;
  upsertRemoteDraft: (item: RemoteDraftInput) => Promise<RemoteDraftRecord>;
  deleteRemoteDraft: (
    profileId: string,
    workspaceId: string,
    remotePath: string,
  ) => Promise<void>;
  createProjectDirectory: (
    parentPath: string,
    projectName: string,
  ) => Promise<string>;
  cloneGitRepository: (
    repoUrl: string,
    parentPath: string,
    onProgress: ((chunk: GitCloneProgress) => void) | undefined,
    streamId: string,
  ) => Promise<string>;
  /** 中止正在进行的克隆：命中的任务会被杀掉进程树并清理半成品目录。 */
  cancelGitClone: (streamId: string) => Promise<boolean>;
  readDirectoryEntries: (dirPath: string) => Promise<DirectoryEntry[]>;
  renameWorkspaceEntry: (
    rootPath: string,
    entryPath: string,
    newName: string,
  ) => Promise<void>;
  deleteWorkspaceEntry: (rootPath: string, entryPath: string) => Promise<void>;
  /** 批量删除工作区条目：单次调用，返回每个条目的删除结果（部分失败不中断）。 */
  deleteWorkspaceEntries: (
    rootPath: string,
    entryPaths: string[],
  ) => Promise<BatchWorkspaceDeleteResult>;
  /** 本地上传：把外部普通文件复制进工作区目录；replaceExisting=false 时同名自动另存。 */
  copyFilesIntoDirectory: (
    rootPath: string,
    targetDir: string,
    sourcePaths: string[],
    replaceExisting: boolean,
  ) => Promise<BatchWorkspaceCopyResult>;
  readFileContent: (filePath: string) => Promise<FileContentResult>;
  /** 结构化预览；section 为工作表名或数据表名，缺省取第一个。 */
  readFilePreview: (
    filePath: string,
    section: string | null,
  ) => Promise<FilePreviewResult>;
  writeFileContent: (filePath: string, content: string) => Promise<void>;
  /** 原子写回 Office 编辑器保存的文档（xlsx / docx / pptx），返回新内容摘要。 */
  writeOfficeDocument: (filePath: string, data: Buffer) => Promise<string>;
  /** 解析聊天正文中的文件路径引用（绝对 / 相对项目根 / 项目内后缀查找），找不到返回 null。 */
  resolveFileLink: (
    rootDir: string | null,
    rawPath: string,
  ) => Promise<ResolvedFileLink | null>;
  /** linked 默认 true：项目属于关联项目组时搜索覆盖组内全部根；false 只搜给定根目录。 */
  searchFiles: (
    rootDir: string,
    query: string,
    linked?: boolean,
  ) => Promise<FileSearchResult[]>;
  searchFileContents: (
    rootDir: string,
    query: string,
    linked?: boolean,
  ) => Promise<FileSearchResult[]>;
  searchFilesByAgent: (
    query: string,
    workspacePath: string,
    onProgress: ((chunk: FileSearchAgentProgress) => void) | undefined,
    linked?: boolean,
  ) => Promise<FileSearchResult[]>;
  listMcpServerConfigs: () => Promise<McpServerConfigRecord[]>;
  upsertMcpServerConfig: (item: McpServerConfigInput) => Promise<void>;
  deleteMcpServerConfig: (serverId: string) => Promise<void>;
  listProjectMcpServerConfigs: (
    projectId: string,
  ) => Promise<ProjectMcpServerConfigRecord[]>;
  upsertProjectMcpServerConfig: (
    projectId: string,
    item: McpServerConfigInput,
  ) => Promise<void>;
  deleteProjectMcpServerConfig: (
    projectId: string,
    serverId: string,
  ) => Promise<void>;
  getLspResourcePolicy: () => Promise<string>;
  setLspResourcePolicy: (policyJson: string) => Promise<void>;
  listLspServerConfigs: () => Promise<LspServerConfigRecord[]>;
  upsertLspServerConfig: (item: LspServerConfigInput) => Promise<void>;
  deleteLspServerConfig: (lang: string) => Promise<void>;
  listProjectLspServerConfigs: (
    projectId: string,
  ) => Promise<LspServerConfigRecord[]>;
  upsertProjectLspServerConfig: (
    projectId: string,
    item: LspServerConfigInput,
  ) => Promise<void>;
  deleteProjectLspServerConfig: (
    projectId: string,
    lang: string,
  ) => Promise<void>;
  /** 项目生效配置合并视图：全局记录 + 项目覆盖（同 lang 覆盖替换全局）。 */
  listEffectiveLspServerConfigs: (
    projectId?: string,
  ) => Promise<LspServerConfigRecord[]>;
  probeLspServerCommands: (
    projectId?: string,
  ) => Promise<LspCommandProbeResult[]>;
  detectProjectStack: (projectRoot: string) => Promise<ProjectStackDetection[]>;
  /** 语言服务器会话运行时状态快照（不触发任何会话创建/回收）。 */
  listLspSessionStatuses: (projectId?: string) => Promise<LspSessionStatus[]>;
  /** 手动启动（预热）指定项目和语言的 LSP 会话。 */
  startLspSession: (
    projectId: string,
    lang: string,
  ) => Promise<LspSessionStatus>;
  /** 精准管理已登记物理会话，不执行项目根前缀操作。 */
  manageLspSession: (
    targetJson: string,
    action: string,
  ) => Promise<LspSessionStatus | null | undefined>;
  /** 手动停止指定项目和语言的 LSP 会话（释放进程与内存）。 */
  stopLspSession: (projectId: string, lang: string) => Promise<boolean>;
  /** 手动重启指定项目和语言的 LSP 会话，可选清理持久化诊断缓存。 */
  restartLspSession: (
    projectId: string,
    lang: string,
    clearCache?: boolean,
  ) => Promise<LspSessionStatus>;
  listHookConfigs: (
    scope: HookScope,
    projectId?: string,
  ) => Promise<HookConfigRecord[]>;
  upsertHookConfig: (item: HookConfigInput) => Promise<void>;
  deleteHookConfig: (
    hookType: string,
    scope: HookScope,
    projectId?: string,
  ) => Promise<void>;
  executeHooks: (input: HookExecuteInput) => Promise<HookExecuteResult>;
  listSubAgentConfigs: (projectId?: string) => Promise<SubAgentConfigRecord[]>;
  getSubAgentConfig: (
    agentId: string,
    projectId?: string,
  ) => Promise<SubAgentConfigRecord | null>;
  upsertSubAgentConfig: (item: SubAgentConfigInput) => Promise<void>;
  deleteSubAgentConfig: (agentId: string, projectId?: string) => Promise<void>;
  listSensitiveCommandConfigs: () => Promise<SensitiveCommandConfigRecord[]>;
  upsertSensitiveCommandConfig: (
    item: SensitiveCommandConfigInput,
  ) => Promise<void>;
  deleteSensitiveCommandConfig: (commandId: string) => Promise<void>;
  resetSensitiveCommandConfigs: () => Promise<void>;
  listProjectSensitiveCommandConfigs: (
    projectId: string,
  ) => Promise<ProjectSensitiveCommandConfigRecord[]>;
  setProjectSensitiveCommandEnabled: (
    projectId: string,
    commandId: string,
    enabled: boolean,
  ) => Promise<void>;
  upsertProjectSensitiveCommandConfig: (
    projectId: string,
    item: ProjectSensitiveCommandConfigInput,
  ) => Promise<void>;
  deleteProjectSensitiveCommandConfig: (
    projectId: string,
    commandId: string,
  ) => Promise<void>;
  /** 工具调用授权前的敏感操作预检查（与执行侧闸门同一套判定）：命中时返回
   *  令牌绑定的操作主体、主体类别与命中项；未命中返回 null。 */
  checkToolSensitiveOperation: (
    toolName: string,
    argsJson: string,
    projectId?: string,
  ) => Promise<SensitiveOperationCheckRecord | null>;
  /** 用决策模型判定一条命中敏感规则的命令是否可直接放行（辅助 / 托管）。
   *  workingDirectory / description 是风险判定的上下文（执行目录、模型意图说明）；
   *  conversationContext 是渲染层裁剪后的会话片段 JSON（仅开关打开时使用）；
   *  matchedRulesJson 是预检查已确认的命中项 JSON（覆盖间接脚本内容与内置诊断，
   *  缺省时由后端按命令文本重算）。 */
  evaluateSensitiveCommandDecision: (
    command: string,
    projectId?: string,
    workingDirectory?: string,
    description?: string,
    conversationContext?: string,
    matchedRulesJson?: string,
  ) => Promise<SensitiveCommandDecisionRecord | null>;
  /** 偏好学习：记录用户在拦截提示中的选择（JSON）；开关未开启时返回 false。 */
  recordSensitiveCommandFeedback: (feedbackJson: string) => Promise<boolean>;
  /** 偏好学习：已记录条数。 */
  getSensitiveCommandFeedbackCount: () => Promise<number>;
  /** 偏好学习：清空记录，返回删除条数。 */
  clearSensitiveCommandFeedback: () => Promise<number>;
  /** 决策 / 嵌入 / 重排模型连接自检：结果持久化并返回，失败写入系统日志。 */
  testDecisionModelConnection: (
    input: DecisionModelTestInput,
  ) => Promise<ModelConnectionTestResult>;
  testEmbeddingConnection: (
    input: EmbeddingTestInput,
  ) => Promise<ModelConnectionTestResult>;
  testRerankingConnection: (
    input: RerankingTestInput,
  ) => Promise<ModelConnectionTestResult>;
  getModelHealthSnapshot: () => Promise<ModelHealthSnapshot>;
  /** 模型注册表（嵌入 / 重排 / 决策模型表）。 */
  listEmbeddingModels: () => Promise<EmbeddingModelEntry[]>;
  upsertEmbeddingModel: (
    model: EmbeddingModelEntry,
  ) => Promise<EmbeddingModelEntry>;
  listRerankingModels: () => Promise<RerankingModelEntry[]>;
  upsertRerankingModel: (
    model: RerankingModelEntry,
  ) => Promise<RerankingModelEntry>;
  listDecisionModels: () => Promise<DecisionModelEntry[]>;
  upsertDecisionModel: (
    model: DecisionModelEntry,
  ) => Promise<DecisionModelEntry>;
  deleteRegisteredModel: (
    kind: RegisteredModelKind,
    modelId: string,
  ) => Promise<ModelDeleteResult>;
  setRegisteredModelEnabled: (
    kind: RegisteredModelKind,
    modelId: string,
    enabled: boolean,
  ) => Promise<void>;
  exportModelConfigs: (
    kind: ModelConfigTransferKind,
    ids: string[],
  ) => Promise<ApiConfigExportResult>;
  inspectModelConfigImport: (
    kind: ModelConfigTransferKind,
    payloadJson: string,
  ) => Promise<ModelConfigImportPreview>;
  importModelConfigs: (
    kind: ModelConfigTransferKind,
    payloadJson: string,
    conflictStrategy: string,
  ) => Promise<ModelConfigImportOutcome>;
  listChatConversations: (
    directoryId: string,
  ) => Promise<ChatConversationRecord[]>;
  listChatConversationsPaginated: (
    directoryId: string,
    limit: number,
    offset: number,
  ) => Promise<ChatConversationPage>;
  /** 跨项目按会话 ID 查询会话记录（供「跨项目通知」使用）。 */
  listChatConversationsByIds: (
    conversationIds: string[],
  ) => Promise<ChatConversationRecord[]>;
  /** 记忆来源解析：按会话 ID 批量查询会话记录（含子代理 / WorkFlow 节点会话）。 */
  listMemorySourceConversations: (
    conversationIds: string[],
  ) => Promise<ChatConversationRecord[]>;
  listPinnedConversations: (
    directoryId: string,
  ) => Promise<ChatConversationRecord[]>;
  searchChatConversations: (
    query: string,
  ) => Promise<ConversationSearchResult[]>;
  getChatConversation: (
    conversationId: string,
  ) => Promise<ChatConversationRecord | null>;
  /** 预览历史会话引用 chip 发送时实际注入的上下文内容（与请求组装共用渲染与预算）。 */
  previewConversationAttachment: (conversationId: string) => Promise<string>;
  listSubAgentConversations: (
    parentConversationId: string,
  ) => Promise<ChatConversationRecord[]>;
  listSubAgentConversationsByParents: (
    parentConversationIds: string[],
  ) => Promise<Record<string, ChatConversationRecord[]>>;
  updateConversationStatus: (
    conversationId: string,
    status: string,
  ) => Promise<void>;
  renameConversation: (conversationId: string, title: string) => Promise<void>;
  renameConversationIfUnchanged: (
    conversationId: string,
    title: string,
    expectedTitle: string,
    expectedSummary: string,
  ) => Promise<boolean>;
  updateConversationStatusIfUnchanged: (
    conversationId: string,
    status: string,
    expectedStatus: string,
  ) => Promise<boolean>;
  updateConversationApiProfile: (
    conversationId: string,
    profileName: string,
  ) => Promise<void>;
  /** 创建主会话，返回新会话 ID；initialText 非空时仅写入一条 user 消息（不触发回合）。 */
  createChatConversation: (
    directoryId: string,
    title: string,
    initialText?: string,
  ) => Promise<string>;
  /** deleteMemories=true 时把该会话（含级联子会话）保存的项目记忆一并删除；默认保留。 */
  deleteConversation: (
    conversationId: string,
    deleteMemories?: boolean,
  ) => Promise<void>;
  /** deleteMemories=true 时把这些会话（含级联子会话）保存的项目记忆一并删除；默认保留。 */
  deleteConversations: (
    conversationIds: string[],
    deleteMemories?: boolean,
    onProgress?: (progress: ConversationDeleteProgress) => void,
  ) => Promise<void>;
  /** 归档会话：从运行库搬移到独立的归档冷数据库（含子代理级联），置顶会话不参与归档。 */
  archiveConversations: (
    conversationIds: string[],
    onProgress?: (progress: ConversationDeleteProgress) => void,
  ) => Promise<void>;
  /** 分页列出归档会话（按归档时间倒序）；keyword 非空时按标题/摘要/预览模糊过滤。 */
  listArchivedConversationsPaginated: (
    directoryId: string,
    keyword: string | undefined,
    limit: number,
    offset: number,
  ) => Promise<ChatConversationPage>;
  /** 还原归档会话：从归档冷数据库搬移回运行库（含子代理级联）。 */
  restoreArchivedConversations: (conversationIds: string[]) => Promise<void>;
  /** 永久删除归档会话（含子代理级联）；onProgress 按真实工作单元推送进度。 */
  deleteArchivedConversations: (
    conversationIds: string[],
    onProgress?: (progress: ConversationDeleteProgress) => void,
  ) => Promise<void>;
  /** 一键永久删除项目下的归档会话（keyword 非空时只删除匹配项）。 */
  deleteAllArchivedConversations: (
    directoryId: string,
    keyword: string,
    onProgress?: (progress: ConversationDeleteProgress) => void,
  ) => Promise<void>;
  saveTaskHistory: (
    conversationId: string,
    responseId: string,
    manifest: string,
  ) => Promise<void>;
  listTaskHistory: (conversationId: string) => Promise<string[]>;
  appendToolMessage: (conversationId: string, content: string) => Promise<void>;
  /** 不请求模型，直接落库「用户消息 + 助手工具调用」交换。 */
  storeManualToolExchange: (
    request: ManualToolExchangeRequest,
  ) => Promise<ResponsesApiResult>;
  /** 用纠错成功后的参数替换已持久化的助手工具调用参数。 */
  updateToolCallArguments: (
    conversationId: string,
    responseId: string,
    callId: string,
    argumentsJson: string,
  ) => Promise<boolean>;
  /** 落库单条工具调用的纠错状态（空字符串清除），供重启后重建纠错树。 */
  updateToolCallCorrection: (
    conversationId: string,
    responseId: string,
    callId: string,
    correctionJson: string,
  ) => Promise<boolean>;
  listChatMessages: (conversationId: string) => Promise<ChatMessageRecord[]>;
  lastMessageUsage: (
    conversationId: string,
  ) => Promise<LastMessageUsage | null>;
  listUserMessages: (conversationId: string) => Promise<UserMessageSummary[]>;
  listChatMessagesPaginated: (
    conversationId: string,
    beforeMessageId: string,
    limit: number,
  ) => Promise<ChatMessagePage>;
  /**
   * 按消息 id 解析用户消息中的第 imageIndex 张图片（0 基）。供远控图片
   * 接口兜底：渲染进程只持有当前会话已加载的内存消息窗口，翻页历史
   * 消息需从数据库 + upload 磁盘解析。
   */
  getChatMessageImage: (
    messageId: string,
    imageIndex: number,
  ) => Promise<{ mimeType: string; base64: string } | null>;

  // ─── 手机远控（HTTP 服务 / 鉴权 / 附件均在原生侧完成）───────────────
  /**
   * 注册渲染进程桥：原生服务需要桌面 UI 实时状态时回调该函数，
   * 回调返回 JSON 字符串（`{ ok: true, value }` 或 `{ ok: false, error }`）。
   */
  setRemoteControlRendererBridge: (
    callback: (request: RemoteControlBridgeRequest) => Promise<string>,
  ) => void;
  /** 启动局域网远控服务（按需一并启动公网回环监听器）。 */
  startRemoteControlServer: (
    options: RemoteControlStartOptions,
  ) => Promise<RemoteControlServerState>;
  /** 停止局域网远控服务与公网回环监听器。 */
  stopRemoteControlServer: () => Promise<void>;
  /** 同步读取远控服务状态（内存快照，无 I/O）。 */
  getRemoteControlServerState: () => RemoteControlServerState;
  /** 应用面板固定的局域网令牌（省略表示回到随机令牌）。 */
  setRemoteControlLanToken: (
    token?: string,
  ) => Promise<RemoteControlServerState>;
  /** 应用面板固定的公网令牌（省略表示回到本次随机令牌）。 */
  setRemoteControlWanToken: (
    token?: string,
  ) => Promise<RemoteControlServerState>;
  /** 启动 / 替换公网回环监听器（SSH2 隧道入口）。 */
  startRemoteWanListener: (
    publicOrigin: string,
    preferredPort: number,
    token?: string,
  ) => Promise<RemoteControlServerState>;
  /** 停止公网回环监听器。 */
  stopRemoteWanListener: () => Promise<void>;
  /** 解析远控附件（渲染进程组装消息时使用）。 */
  resolveRemoteAttachments: (
    ids: string[],
    context: RemoteControlAttachmentContext,
    generation: number,
  ) => Promise<RemoteControlResolvedAttachment[]>;

  findLatestToolResult: (
    conversationId: string,
    toolName: string,
  ) => Promise<string | null>;
  forkConversation: (
    sourceConversationId: string,
    upToResponseId: string,
  ) => Promise<ChatConversationRecord>;
  generateConversationSummary: (
    conversationId: string,
    basicModel?: string,
  ) => Promise<string>;
  cancelConversationSummary: (conversationId: string) => boolean;
  fetchAvailableModels: () => Promise<Model[]>;
  fetchAvailableModelsForConfig: (config: ApiModelsConfig) => Promise<Model[]>;
  /** 解析指定模型的上下文 / 输出上限（渠道清单优先，缺失部分查公共规格源）。 */
  resolveModelLimitsForConfig: (
    config: ApiModelsConfig,
    modelId: string,
  ) => Promise<ModelLimits | null>;
  /** 把指定 API 档案的上下文 / 输出上限同步到该模型，返回最新档案列表。 */
  syncApiProfileModelLimits: (
    profileName: string,
    modelId: string,
  ) => Promise<ApiConfigRecord[]>;
  createResponseStream: (
    request: ResponsesApiRequest,
    onChunk: (chunk: ResponsesApiStreamChunk) => void,
    streamId: string,
  ) => Promise<ResponsesApiResult>;
  abortResponseStream: (streamId: string) => boolean;
  abortToolExecution: (toolExecutionId: string, reason?: string) => boolean;
  /** 把仍在运行的 bash 前台命令切换为后台任务（不重启命令）。 */
  detachToolExecution: (toolExecutionId: string) => boolean;
  listMcpTools: () => Promise<McpToolDefinition[]>;
  /** 使用基础模型修复失败工具调用的参数（渲染层负责重试与执行）。 */
  correctToolCall: (
    request: ToolCorrectionRequest,
  ) => Promise<ToolCorrectionResponse>;
  /** 取消指定会话在途的工具纠错请求（AI Loop 被取消时调用）。 */
  cancelToolCorrection: (conversationId: string) => boolean;
  /** 基础模型预测用户下一条消息（回复预测）。 */
  predictReply: (
    request: ReplyPredictionRequest,
  ) => Promise<ReplyPredictionResult>;
  abortReplyPrediction: (requestId: string) => Promise<boolean>;
  listAvailableSkills: (projectId?: string) => Promise<SkillDefinition[]>;
  setSkillEnabled: (
    projectId: string | undefined,
    skillId: string,
    enabled: boolean,
  ) => Promise<void>;
  listProjectSkills: (projectId: string) => Promise<ProjectSkillDefinition[]>;
  setProjectSkillEnabled: (
    projectId: string,
    skillId: string,
    enabled: boolean,
  ) => Promise<void>;
  installSkillFromGithub: (
    url: string,
    location: "global" | "project",
    projectId?: string,
  ) => Promise<SkillBatchInstallResult>;
  uninstallGithubSkill: (
    skillId: string,
    projectId?: string,
  ) => Promise<SkillUninstallResult>;
  listGithubSkills: () => Promise<GithubSkillRecord[]>;
  listMcpServerTools: (configServerId: string) => Promise<McpToolStatus[]>;
  /** 启动远程 MCP 服务器的 OAuth 授权（浏览器登录 + 本地回调）。 */
  startMcpOAuthLogin: (
    projectId: string | undefined,
    configServerId: string,
  ) => Promise<McpOAuthLoginStart>;
  /** 查询 MCP OAuth 授权会话状态。 */
  getMcpOAuthLoginStatus: (
    sessionId: string,
  ) => Promise<McpOAuthLoginStatus | null>;
  /** 取消仍在等待的 MCP OAuth 授权会话。 */
  cancelMcpOAuthLogin: (sessionId: string) => Promise<boolean>;
  testMcpApiEndpoint: (input: McpApiTestInput) => Promise<McpApiTestResult>;
  listMcpProjectServers: (
    projectId: string,
  ) => Promise<McpProjectServerStatus[]>;
  /** 全局 MCP 服务器目录（不依赖项目，供全局子代理选择工具）。 */
  listMcpGlobalServers: () => Promise<McpProjectServerStatus[]>;
  listMcpGlobalBuiltinServers: () => Promise<McpProjectServerStatus[]>;
  diagnoseSubAgentTools: (
    projectId: string | undefined | null,
    toolsJson: string,
  ) => Promise<SubAgentUnavailableTool[]>;
  /**
   * 项目 MCP 服务器快速列表：外部服务器工具只读 Rust 进程内缓存，不连接
   * 服务器；未命中的服务器以 `toolsPending` 标记，需调用方后台补发现。
   * 保存 / 启停 / 删除配置后的列表刷新用它，避免被慢服务器阻塞。
   */
  listMcpProjectServersCached: (
    projectId: string,
  ) => Promise<McpProjectServerStatus[]>;
  listMcpProjectServerTools: (
    projectId: string,
    serverId: string,
  ) => Promise<McpProjectToolStatus[]>;
  setMcpProjectServerEnabled: (
    projectId: string,
    serverId: string,
    enabled: boolean,
  ) => Promise<void>;
  /** 一键设置延迟加载：工具 schema 不进上下文，由 toolSearch 按需注入。 */
  setMcpProjectServerDeferredLoading: (
    projectId: string,
    serverId: string,
    deferred: boolean,
  ) => Promise<void>;
  setMcpProjectToolEnabled: (
    projectId: string,
    toolName: string,
    enabled: boolean,
  ) => Promise<void>;
  setMcpToolEnabled: (toolName: string, enabled: boolean) => Promise<void>;
  setMcpGlobalServerEnabled: (
    serverId: string,
    enabled: boolean,
  ) => Promise<void>;
  setMcpToolsEnabled: (toolNames: string[], enabled: boolean) => Promise<void>;
  setMcpProjectToolsEnabled: (
    projectId: string,
    toolNames: string[],
    enabled: boolean,
  ) => Promise<void>;
  authorizeSensitiveCommand: (command: string, token: string) => Promise<void>;
  writeInteractiveStdin: (sessionId: string, input: string) => Promise<void>;
  /** 注册（或清除）对话请求代理回调：请求体发出前与 SSE 响应事件送达前调用。 */
  setRequestProxyHandler: (
    handler: ((message: string) => Promise<string>) | null,
  ) => void;
  /** 告知原生侧当前是否存在代理脚本；不存在时请求阶段直接放行。 */
  setRequestProxyEnabled: (enabled: boolean) => void;
  /** 仓库 Wiki：注册任务事件回调（主进程广播给窗口）。 */
  setRepoWikiEventHandler: (
    handler: ((event: RepoWikiEvent) => void) | null,
  ) => void;
  repoWikiLoad: (projectPath: string) => Promise<string | null | undefined>;
  repoWikiStart: (options: RepoWikiStartOptions) => Promise<void>;
  repoWikiStop: (projectPath: string) => boolean;
  repoWikiPause: (projectPath: string) => Promise<void>;
  repoWikiResume: (projectPath: string) => Promise<void>;
  repoWikiRetryPage: (projectPath: string, pageId: string) => Promise<void>;
  repoWikiExport: (projectPath: string, targetPath: string) => Promise<number>;
  repoWikiImport: (projectPath: string, json: string) => Promise<number>;
  repoWikiDelete: (projectPath: string) => Promise<boolean>;
  repoWikiSetAutoRefresh: (
    projectPath: string,
    enabled: boolean,
  ) => Promise<void>;
  repoWikiUpdateSettings: (options: RepoWikiSettingsOptions) => Promise<void>;
  repoWikiNotifyTurnEnded: (projectPath: string) => Promise<boolean>;
  repoWikiFilePath: (projectPath: string) => string;
  /** Registers the SSH remote-command dispatcher used by checkpoint APIs. */
  setCheckpointRemoteCallback: (
    callback: ((command: RemoteWorkspaceCommand) => Promise<string>) | null,
  ) => void;
  releaseModelRequest: (streamId: string) => Promise<void>;
  callMcpTool: (
    toolFullName: string,
    argsJson: string,
    projectId: string | undefined,
    checkpointIds: string[] | undefined,
    checkpointWorkDir: string | undefined,
    sensitiveAuthorizationToken: string | undefined,
    onChunk: (chunk: BashStreamChunk) => void,
    onBrowserCommand: (command: BrowserCommand) => Promise<string>,
    onWebSearchCommand: (command: WebSearchCommand) => Promise<string>,
    onUserQuestion: (question: UserQuestionCommand) => Promise<string>,
    onAppControl: (command: AppControlCommand) => Promise<string>,
    onRemoteWorkspaceCommand: (
      command: RemoteWorkspaceCommand,
    ) => Promise<string>,
    onTerminalCommand: (command: TerminalCommand) => Promise<string>,
    subAgentAllowedTools: string[] | undefined,
    conversationId: string | undefined,
    modelRequestId?: string,
  ) => Promise<string>;
  engineInfo: () => string;
  sum: (a: number, b: number) => number;
  /**
   * 设置窗口外边框颜色（Windows 11 DWM 描边）。
   * `handle` 为窗口原生句柄，`color` 为 COLORREF（0x00BBGGRR），
   * 传 null 表示不绘制边框。
   */
  setWindowBorderColor: (
    handle: number,
    color: number | null,
  ) => Promise<boolean>;
  detectTerminals: () => Promise<DetectedTerminal[]>;
  /** 解析登录 PATH（注册表 + 继承的合并值），PTY 创建时刷新用 */
  resolveLoginPathForTerminal: () => Promise<string | null>;
  gitListWorktrees: (directoryId: string) => Promise<GitWorktreeInfo[]>;
  gitCreateWorktree: (
    directoryId: string,
    branchName: string,
    baseRef: string,
  ) => Promise<GitWorktreeInfo>;
  gitRemoveWorktree: (directoryId: string, worktreeId: string) => Promise<void>;
  getConversationWorktree: (
    conversationId: string,
  ) => Promise<GitWorktreeInfo | null>;
  getConversationWorktrees: (
    conversationIds: string[],
  ) => Promise<ConversationWorktreeInfo[]>;
  setConversationWorktree: (
    conversationId: string,
    worktreeId: string | null,
  ) => Promise<void>;
  getGitStatus: (
    repoPath: string,
    statusLimit: number,
  ) => Promise<GitStatusResult>;
  getGitHead: (repoPath: string) => Promise<GitHeadInfo>;
  getGitBranches: (repoPath: string) => Promise<GitBranch[]>;
  getGitWorktrees?: (repoPath: string) => Promise<GitWorktree[]>;
  gitStageFiles: (
    repoPath: string,
    filePaths: string[],
  ) => Promise<GitStageResult>;
  gitUnstageFiles: (
    repoPath: string,
    filePaths: string[],
  ) => Promise<GitStageResult>;
  gitStageAll: (repoPath: string) => Promise<GitStageResult>;
  gitUnstageAll: (repoPath: string) => Promise<GitStageResult>;
  gitCommit: (repoPath: string, message: string) => Promise<GitCommitResult>;
  gitRemotes: (repoPath: string) => Promise<GitRemoteInfo[]>;
  gitPush: (
    repoPath: string,
    remote?: string,
    branch?: string,
    setUpstream?: boolean,
  ) => Promise<GitPushPullResult>;
  gitPull: (
    repoPath: string,
    remote?: string,
    branch?: string,
  ) => Promise<GitPushPullResult>;
  gitFetch: (repoPath: string) => Promise<GitPushPullResult>;
  gitCheckout: (
    repoPath: string,
    branchName: string,
  ) => Promise<GitCheckoutResult>;
  gitCreateBranch: (
    repoPath: string,
    branchName: string,
  ) => Promise<GitCheckoutResult>;
  gitFileDiff: (
    repoPath: string,
    filePath: string,
    staged: boolean,
  ) => Promise<GitDiffResult>;
  gitFileContent: (
    repoPath: string,
    filePath: string,
    revision: string | null,
  ) => Promise<FileContentResult>;
  gitDiscardChanges: (
    repoPath: string,
    filePaths: string[],
  ) => Promise<GitStageResult>;
  getGitLog: (
    repoPath: string,
    skip: number,
    limit: number,
  ) => Promise<GitLogEntry[]>;
  getGitCommitStat: (repoPath: string, hash: string) => Promise<GitCommitStat>;
  getGitCommitFiles: (
    repoPath: string,
    hash: string,
  ) => Promise<GitCommitFile[]>;
  getCommitDiff: (repoPath: string, hash: string) => Promise<GitDiffResult>;
  gitCommitFileDiff: (
    repoPath: string,
    hash: string,
    filePath: string,
  ) => Promise<GitDiffResult>;
  gitCherryPick: (repoPath: string, hash: string) => Promise<GitStageResult>;
  gitRevert: (
    repoPath: string,
    hash: string,
    mainline?: number | null,
  ) => Promise<GitStageResult>;
  gitReset: (
    repoPath: string,
    hash: string,
    mode: string,
  ) => Promise<GitStageResult>;
  gitAmend: (
    repoPath: string,
    message?: string | null,
  ) => Promise<GitCommitResult>;
  gitMerge: (
    repoPath: string,
    refName: string,
    noFf: boolean,
  ) => Promise<GitStageResult>;
  gitRebase: (repoPath: string, onto: string) => Promise<GitStageResult>;
  gitRebaseSequence: (
    repoPath: string,
    base: string,
    actions: RebaseStep[],
  ) => Promise<GitStageResult>;
  gitGetOperationState: (repoPath: string) => Promise<GitOperationState>;
  gitOperationContinue: (repoPath: string) => Promise<GitStageResult>;
  gitOperationAbort: (repoPath: string) => Promise<GitStageResult>;
  gitOperationSkip: (repoPath: string) => Promise<GitStageResult>;
  gitResolveConflict: (
    repoPath: string,
    filePath: string,
    strategy: string,
  ) => Promise<GitStageResult>;
  gitStashList: (repoPath: string) => Promise<GitStashEntry[]>;
  gitStashPush: (
    repoPath: string,
    message?: string | null,
    includeUntracked?: boolean,
  ) => Promise<GitStageResult>;
  gitStashApply: (repoPath: string, index: number) => Promise<GitStageResult>;
  gitStashPop: (repoPath: string, index: number) => Promise<GitStageResult>;
  gitStashDrop: (repoPath: string, index: number) => Promise<GitStageResult>;
  gitStashDiff: (repoPath: string, index: number) => Promise<GitDiffResult>;
  gitGetTags: (repoPath: string) => Promise<GitTagInfo[]>;
  gitCreateTag: (
    repoPath: string,
    name: string,
    target?: string | null,
    message?: string | null,
  ) => Promise<GitStageResult>;
  gitDeleteTag: (repoPath: string, name: string) => Promise<GitStageResult>;
  gitPushTag: (
    repoPath: string,
    remote: string,
    name: string,
  ) => Promise<GitStageResult>;
  gitDeleteRemoteTag: (
    repoPath: string,
    remote: string,
    name: string,
  ) => Promise<GitStageResult>;
  gitApplyPatch: (
    repoPath: string,
    patch: string,
    mode: string,
  ) => Promise<GitStageResult>;
  gitDiffStats: (repoPath: string) => Promise<GitFileDiffStat[]>;
  gitAddToGitignore: (
    repoPath: string,
    paths: string[],
  ) => Promise<GitStageResult>;
  gitForcePush: (
    repoPath: string,
    remote?: string | null,
    branch?: string | null,
  ) => Promise<GitStageResult>;
  gitPullWithStrategy: (
    repoPath: string,
    remote?: string | null,
    branch?: string | null,
    strategy?: string,
  ) => Promise<GitStageResult>;
  gitFetchSummary: (repoPath: string) => Promise<GitFetchSummary>;
  gitBranchDivergence: (repoPath: string) => Promise<GitBranchDivergence[]>;
  gitSetUpstream: (
    repoPath: string,
    branch: string,
    upstream: string,
  ) => Promise<GitStageResult>;
  gitUnsetUpstream: (
    repoPath: string,
    branch: string,
  ) => Promise<GitStageResult>;
  gitDeleteRemoteBranch: (
    repoPath: string,
    remote: string,
    branch: string,
  ) => Promise<GitStageResult>;
  gitRemoteAdd: (
    repoPath: string,
    name: string,
    url: string,
  ) => Promise<GitStageResult>;
  gitRemoteRemove: (repoPath: string, name: string) => Promise<GitStageResult>;
  gitRemoteSetUrl: (
    repoPath: string,
    name: string,
    url: string,
  ) => Promise<GitStageResult>;
  gitRemoteRename: (
    repoPath: string,
    oldName: string,
    newName: string,
  ) => Promise<GitStageResult>;
  gitLogFiltered: (
    repoPath: string,
    skip: number,
    limit: number,
    path?: string | null,
    author?: string | null,
    grep?: string | null,
    since?: string | null,
    until?: string | null,
  ) => Promise<GitLogEntry[]>;
  gitFileHistory: (
    repoPath: string,
    path: string,
    skip: number,
    limit: number,
  ) => Promise<GitLogEntry[]>;
  gitBlame: (repoPath: string, path: string) => Promise<GitBlameLine[]>;
  gitCompareRefs: (
    repoPath: string,
    base: string,
    head: string,
  ) => Promise<GitCommitFile[]>;
  gitCompareFileDiff: (
    repoPath: string,
    base: string,
    head: string,
    path: string,
  ) => Promise<GitDiffResult>;
  gitReflog: (repoPath: string, limit: number) => Promise<GitReflogEntry[]>;
  gitCommitSignature: (
    repoPath: string,
    hash: string,
  ) => Promise<GitCommitSignature>;
  discoverGitRepos: (
    rootPath: string,
    maxDepth: number,
    ignoredFolders: string[],
  ) => Promise<GitRepoInfo[]>;
  getGitIdentity: (repoPath: string) => Promise<GitIdentity>;
  startGitWatch: (
    repoPath: string,
    debounceMs: number,
    onChange: (repoPath: string) => void,
  ) => void;
  stopGitWatch: (repoPath: string) => void;
  /** 监听单个本地文件变更（父目录非递归监听 + 防抖），用于文件阅读器自动刷新。 */
  startFileWatch: (
    filePath: string,
    debounceMs: number,
    onChange: (filePath: string) => void,
  ) => void;
  stopFileWatch: (filePath: string) => void;
  /** 注册 Windows 资源管理器文件夹右键菜单；非 Windows 平台返回 false。 */
  registerExplorerContextMenu: (options: {
    title: string;
    executable: string;
    appPath?: string | null;
    icon: string;
    switchName: string;
    preview: boolean;
  }) => Promise<boolean>;
  /** 规整右键菜单传入的目录路径并确认目录存在；无效时返回 null。 */
  resolveShellDirectoryPath: (raw: string) => Promise<string | null>;
  preparePromptOptimization: (streamId: string) => boolean;
  abortPromptOptimization: (streamId: string) => boolean;
  optimizePrompt: (
    request: NativePromptOptimizationRequest,
    onChunk: (chunk: ResponsesApiStreamChunk) => void,
    onProgress?: (phase: string) => void,
  ) => Promise<NativePromptOptimizationResult>;
  getPromptContextStatus?: (
    bindingJson: string,
    apiProfile?: string,
    model?: string,
    optionsJson?: string,
  ) => Promise<string>;
  grantPromptContextAccess?: (
    bindingJson: string,
    apiProfile?: string,
    model?: string,
    optionsJson?: string,
    authorizationTicket?: string,
  ) => Promise<string>;
  revokePromptContextAccess?: (
    bindingJson: string,
    apiProfile?: string,
    model?: string,
    optionsJson?: string,
  ) => Promise<boolean>;
  getPromptContextSourcePreview?: (
    contextHandle: string,
    sourceId: string,
    ownerId: string,
  ) => Promise<string>;
  generateCommitMessage: (
    repoPath: string,
    onChunk: (chunk: ResponsesApiStreamChunk) => void,
    streamId: string,
    hint: string,
  ) => Promise<ResponsesApiResult>;
  generateCommitMessageFromDiff: (
    diff: string,
    onChunk: (chunk: ResponsesApiStreamChunk) => void,
    streamId: string,
    hint: string,
  ) => Promise<ResponsesApiResult>;
  gitAiAssist: (
    repoPath: string,
    task: string,
    payload: string,
    onChunk: (chunk: ResponsesApiStreamChunk) => void,
    streamId: string,
  ) => Promise<ResponsesApiResult>;
  gitAiAssistFromContent: (
    content: string,
    task: string,
    payload: string,
    onChunk: (chunk: ResponsesApiStreamChunk) => void,
    streamId: string,
  ) => Promise<ResponsesApiResult>;
  generateThemePalette: (
    imagePath: string,
    profileName: string,
    onChunk: (chunk: ResponsesApiStreamChunk) => void,
    streamId: string,
  ) => Promise<ResponsesApiResult>;
  generateCharacterCard: (
    imagePath: string,
    profileName: string,
    language: string,
    onChunk: (chunk: ResponsesApiStreamChunk) => void,
    streamId: string,
  ) => Promise<ResponsesApiResult>;
  createCheckpoint: (workDir: string) => Promise<string>;
  restoreCheckpoint: (checkpointId: string, workDir: string) => Promise<void>;
  restoreCheckpoints: (
    checkpointIds: string[],
    workDir: string,
  ) => Promise<void>;
  deleteCheckpoint: (checkpointId: string) => Promise<void>;
  /** 整理旧版检查点布局（扁平目录/对象 → 日期分片/哈希分桶）；返回搬移条目数。 */
  migrateCheckpointLayout: () => Promise<number>;
  listCheckpointChanges: (
    checkpointId: string,
    workDir: string,
  ) => Promise<CheckpointFileChange[]>;
  listCheckpointChangesBatch: (
    checkpointIds: string[],
    workDir: string,
    includeAll?: boolean,
  ) => Promise<CheckpointFileChange[]>;
  listCheckpointSummariesBatch: (
    checkpointIds: string[],
    workDir: string,
    includeAll?: boolean,
  ) => Promise<CheckpointFileSummary[]>;
  listCheckpointManifestEntries: (
    checkpointIds: string[],
  ) => Promise<CheckpointManifestEntriesResult[]>;
  readCheckpointManifestEntryStats: (
    checkpointId: string,
    path: string,
  ) => Promise<CheckpointFileSummary>;
  readCheckpointManifestDiffPage: (
    checkpointId: string,
    path: string,
    startRow: number,
    maxRows: number,
    maxBytes: number,
  ) => Promise<CheckpointDiffPage>;
  readCheckpointDiffPage: (
    checkpointIds: string[],
    workDir: string,
    path: string,
    startRow: number,
    maxRows: number,
    maxBytes: number,
  ) => Promise<CheckpointDiffPage>;
  truncateConversationFromResponse: (
    conversationId: string,
    responseId: string,
  ) => Promise<void>;
  truncateConversationFromMessage: (
    conversationId: string,
    messageId: string,
  ) => Promise<void>;
  listTodosForRollback: (
    sessionId: string,
    responseId: string,
  ) => Promise<string>;
  listUsageRecords: (
    conversationId: string,
    directoryId: string,
    profileName: string,
    limit: number,
    offset: number,
  ) => Promise<UsageRecordPage>;
  getUsageSummary: (
    since: string,
    until: string,
    profileName: string,
  ) => Promise<UsageSummary>;
  getUsageDailyBreakdown: (
    since: string,
    until: string,
    profileName: string,
  ) => Promise<DailyUsageBreakdown[]>;
  getUsageModelBreakdown: (
    since: string,
    until: string,
    profileName: string,
  ) => Promise<ModelUsageBreakdown[]>;
  listUsageProfileNames: () => Promise<string[]>;
  getUsageActivity: (
    since: string,
    until: string,
    profileName: string,
  ) => Promise<UsageActivity>;
  listUsageProfiles: () => Promise<UsageProfileInfo[]>;
  deleteUsageRecords: (since: string, until: string) => Promise<number>;
  writeAppLog: (input: AppLogInput) => Promise<void>;
  /** Executes a scheduled-task pre-script (shell command) in the project cwd. */
  runPreScript: (
    command: string,
    cwd: string,
    timeoutMs: number,
    envJson: string,
  ) => Promise<PreScriptResult>;
  syncScheduledWake: (
    options: ScheduledWakeOptions,
  ) => Promise<ScheduledWakeResult>;
  listAppLogs: (
    level: string,
    module: string,
    since: string,
    until: string,
    limit: number,
    offset: number,
  ) => Promise<AppLogPage>;
  clearAppLogs: () => Promise<number>;
  /** 系统日志里出现过的模块名（去重排序），供按模块筛选。 */
  listAppLogModules: () => Promise<string[]>;
  /** 系统日志保留天数：0 = 不清理，未配置时默认 7 天。 */
  getAppLogsRetentionDays: () => Promise<number>;
  setAppLogsRetentionDays: (days: number) => Promise<void>;
  /** 按当前保留期清理过期系统日志，返回删除条数。 */
  pruneAppLogs: () => Promise<number>;
  /** 导出系统日志内容（format: text | json；groupByDay 按日期拆分为多个文件片段）。 */
  exportAppLogs: (
    level: string,
    module: string,
    since: string,
    until: string,
    ids: string[],
    format: string,
    groupByDay: boolean,
  ) => Promise<AppLogExportFile[]>;
  exportConversation: (
    conversationId: string,
    format: string,
  ) => Promise<string>;
  /** 会话 JSON 导入：Rust 读取文件、解析并写入新的会话与消息，返回结果 JSON。 */
  importConversation: (
    directoryId: string,
    filePath: string,
  ) => Promise<string>;
  /** Markdown 表格导出：Rust 生成 CSV / XLSX 文件字节（rowsJson 为二维字符串数组）。 */
  exportMarkdownTable: (format: string, rowsJson: string) => Promise<Buffer>;
  listMemos: (
    directoryId: string,
    limit: number,
    offset: number,
    status?: string,
    sortField?: string,
    sortOrder?: string,
    keyword?: string,
  ) => Promise<MemoPage>;
  createMemo: (directoryId: string, content: string) => Promise<MemoRecord>;
  updateMemoContent: (memoId: string, content: string) => Promise<MemoRecord>;
  updateMemoStatus: (memoId: string, status: string) => Promise<MemoRecord>;
  deleteMemo: (memoId: string) => Promise<void>;
  /** 按 memo_id 批量删除备忘，单事务原子执行，返回实际删除条数。 */
  deleteMemos: (memoIds: string[]) => Promise<number>;
  getMemoCountSummary: (directoryId: string) => Promise<MemoCountSummary>;
  listFileReviewAnnotations: (
    sourceKey: string,
    filePath: string,
  ) => Promise<FileReviewAnnotationRecord[]>;
  createFileReviewAnnotation: (
    sourceKey: string,
    filePath: string,
    anchorJson: string,
    content: string,
  ) => Promise<FileReviewAnnotationRecord>;
  updateFileReviewAnnotation: (
    sourceKey: string,
    filePath: string,
    annotationId: string,
    content: string,
  ) => Promise<FileReviewAnnotationRecord>;
  deleteFileReviewAnnotation: (
    sourceKey: string,
    filePath: string,
    annotationId: string,
  ) => Promise<void>;
  listDiffReviewComments: (
    directoryId: string,
    filePath: string,
  ) => Promise<DiffReviewCommentRecord[]>;
  createDiffReviewComment: (
    directoryId: string,
    filePath: string,
    side: string,
    lineNumber: number,
    lineContent: string,
    content: string,
  ) => Promise<DiffReviewCommentRecord>;
  updateDiffReviewComment: (
    commentId: string,
    content: string,
  ) => Promise<DiffReviewCommentRecord>;
  deleteDiffReviewComment: (commentId: string) => Promise<void>;
  deleteDiffReviewCommentsForFile: (
    directoryId: string,
    filePath: string,
  ) => Promise<number>;
  upsertProjectMemory: (
    directoryId: string,
    kind: string,
    title: string,
    content: string,
    importance: number,
    tags?: string[],
    source?: string,
    status?: string,
    sessionId?: string,
    conversationId?: string,
    responseId?: string,
  ) => Promise<MemoryRecord>;
  listProjectMemories: (
    directoryId: string,
    limit: number,
    offset: number,
    status?: string,
    kind?: string,
    scope?: string,
  ) => Promise<MemoryPage>;
  /** 面板关键词检索：与列表同形分页（条目 + 命中总数 + 是否有更多）。 */
  searchProjectMemories: (
    directoryId: string,
    query: string,
    limit: number,
    offset: number,
    status?: string,
    kind?: string,
    scope?: string,
  ) => Promise<MemoryPage>;
  /** 列出多个会话（主会话 + 其子代理 / WorkFlow 节点会话）保存的记忆。 */
  listProjectMemoriesByConversations: (
    conversationIds: string[],
    limit?: number,
  ) => Promise<MemoryRecord[]>;
  updateProjectMemory: (
    memoryId: string,
    kind?: string,
    title?: string,
    content?: string,
    importance?: number,
    status?: string,
    tags?: string[],
    directoryId?: string,
  ) => Promise<MemoryRecord>;
  deleteProjectMemory: (memoryId: string) => Promise<boolean>;
  clearProjectMemories: (directoryId: string) => Promise<number>;
  clearGlobalMemories: () => Promise<number>;
  getProjectMemoryStats: (directoryId: string) => Promise<MemoryStats>;
  countProjectMemoriesByConversations: (
    conversationIds: string[],
  ) => Promise<number>;
  listProjectMemoriesByConversation: (
    conversationId: string,
    limit?: number,
  ) => Promise<MemoryRecord[]>;
  deleteProjectMemoriesByConversation: (
    conversationId: string,
  ) => Promise<number>;
  /** 回滚预览：列出被回滚轮次（及级联会话）保存的项目记忆清单。 */
  listProjectMemoriesForRollback: (
    conversationId: string,
    boundaryMessageId?: string,
    boundaryResponseId?: string,
    cascadeConversationIds?: string[],
  ) => Promise<MemoryRecord[]>;
  /** 回滚确认后：按 memory_id 批量删除记忆，返回删除条数。 */
  deleteProjectMemoriesByIds: (memoryIds: string[]) => Promise<number>;
  listScheduledTasks: () => Promise<ScheduledTaskRecord[]>;
  upsertScheduledTask: (
    input: ScheduledTaskRecordInput,
  ) => Promise<ScheduledTaskRecord>;
  deleteScheduledTask: (taskId: string) => Promise<void>;
  clearScheduledTasks: (directoryId: string | null) => Promise<number>;
  appendScheduledTaskRun: (taskId: string, runAt: string) => Promise<string>;
  finalizeScheduledTaskRun: (
    taskId: string,
    runId: string,
    status: string,
    durationMs?: number,
    error?: string,
  ) => Promise<void>;
  /** Marks run rows left "running" by a crashed session as errored. */
  reconcileScheduledTaskRuns: () => Promise<number>;
  sha256File: (filePath: string) => Promise<string>;
  getImageLibraryRoot: () => Promise<string>;
  getImageLibraryDir: () => Promise<string>;
  setImageLibraryDir: (dir: string) => Promise<void>;
  listImageLibrary: () => Promise<ImageLibraryRecord[]>;
  listImageAlbums: () => Promise<ImageAlbumRecord[]>;
  createImageAlbum: (name: string) => Promise<ImageAlbumRecord>;
  renameImageAlbum: (id: string, name: string) => Promise<ImageAlbumRecord>;
  deleteImageAlbum: (id: string) => Promise<void>;
  setImageAlbum: (imageId: string, albumId: string | null) => Promise<void>;
  /** 设置相册手动封面（imageId 传 null 清除，回退最新一张图） */
  setImageAlbumCover: (
    albumId: string,
    imageId: string | null,
  ) => Promise<ImageAlbumRecord>;
  /** 相册拖拽排序：按给定顺序持久化 sort_order */
  reorderImageAlbums: (orderedIds: string[]) => Promise<void>;
  /** 手动导入媒体文件（复制进媒体库目录并写入索引），返回成功导入的记录 */
  importImageFiles: (filePaths: string[]) => Promise<ImageLibraryRecord[]>;
  /** 扫描旧消息中 snow_native_tool_snapshot 的内嵌 base64 图片并落盘写入媒体库 */
  migrateLegacyNativeImages: () => Promise<LegacyNativeImageMigrationResult>;
  readImageLibraryFile: (relativePath: string) => Promise<string | null>;
  /** HTML 渲染器：规范化并写入内容寻址预览缓存（已存在则跳过）。 */
  materializeHtmlPreview: (
    html: string,
    title: string | null,
  ) => Promise<HtmlPreviewDocument>;
  /** HTML 渲染器：按文档 id 解析预览缓存文件路径（非法或缺失返回 null）。 */
  resolveHtmlPreviewFile: (id: string) => Promise<string | null>;
  /** HTML 渲染器：把规范化后的完整文档写到指定路径（下载）。 */
  exportHtmlPreview: (
    html: string,
    title: string | null,
    targetPath: string,
  ) => Promise<void>;
  /** 浏览器脚本：解析并缓存 source map（JSON 文本或 data: URL），返回 sources。 */
  browserSourceMapLoad: (key: string, content: string) => Promise<string[]>;
  /** 浏览器脚本：每个 source 是否带 sourcesContent。 */
  browserSourceMapContentFlags: (key: string) => Promise<boolean[]>;
  /** 浏览器脚本：原始位置换算为生成位置（0 起行列）。 */
  browserSourceMapResolve: (
    key: string,
    sourceIndex: number,
    line: number,
    column: number | null,
  ) => Promise<BrowserSourceMapLocation | null>;
  /** 浏览器脚本：在 source map 的原始源码内容里搜索。 */
  browserSourceMapSearch: (
    key: string,
    query: string,
    isRegex: boolean,
    caseSensitive: boolean,
    limit: number,
    sourceIndexes: number[] | null,
  ) => Promise<BrowserScriptTextMatch[]>;
  /** 浏览器脚本：在一段脚本文本里搜索。 */
  browserScriptTextSearch: (
    content: string,
    query: string,
    isRegex: boolean,
    caseSensitive: boolean,
    limit: number,
  ) => Promise<BrowserScriptTextMatch[]>;
  /** 浏览器脚本：释放 key 以 prefix 开头的 source map 缓存。 */
  browserSourceMapRelease: (prefix: string) => Promise<void>;
  deleteImageLibraryImage: (id: string) => Promise<void>;
  countConversationImages: (conversationIds: string[]) => Promise<number>;
  /** 级联删除会话引用的图库图片，onProgress 按真实处理的图片数量推送进度。 */
  deleteConversationImages: (
    conversationIds: string[],
    onProgress?: (progress: ConversationImageDeleteProgress) => void,
  ) => Promise<number>;
  /** 准备图库迁移：校验目标目录并写入迁移日志；返回待迁移图片数量（0 表示无需迁移） */
  prepareImageLibraryMigration: (targetDir: string) => Promise<number>;
  /** 复制下一批图库文件并返回迁移进度 */
  migrateImageLibraryChunk: () => Promise<ImageLibraryMigrationProgress>;
  /** 提交迁移：写入新目录设置并清理旧根目录文件 */
  commitImageLibraryMigration: () => Promise<void>;
  /** 回滚迁移：删除已复制到新目录的文件并移除日志（幂等） */
  rollbackImageLibraryMigration: () => Promise<void>;
  /** 读取检查点自定义保存目录（空字符串表示使用默认目录） */
  getCheckpointDir: () => Promise<string>;
  /** 设置检查点自定义保存目录（传入空字符串重置为默认目录） */
  setCheckpointDir: (dir: string) => Promise<void>;
  /** 读取上传图片自定义保存目录（空字符串表示使用默认目录） */
  getUploadDir: () => Promise<string>;
  /** 设置上传图片自定义保存目录（传入空字符串重置为默认目录） */
  setUploadDir: (dir: string) => Promise<void>;
  /** 检查点根目录绝对路径（优先用户自定义路径，回退默认） */
  getCheckpointRoot: () => Promise<string>;
  /** 上传图片根目录绝对路径（优先用户自定义路径，回退默认） */
  getUploadRoot: () => Promise<string>;
  /** 准备存储目录迁移：校验目标目录并写入迁移日志；返回待迁移文件数量（0 表示无需迁移） */
  prepareStorageMigration: (
    kind: StorageLocationKind,
    targetDir: string,
  ) => Promise<number>;
  /** 复制下一批存储目录文件并返回迁移进度 */
  migrateStorageChunk: (
    kind: StorageLocationKind,
  ) => Promise<StorageMigrationProgress>;
  /** 提交迁移：写入新目录设置并清理旧根目录文件 */
  commitStorageMigration: (kind: StorageLocationKind) => Promise<void>;
  /** 回滚迁移：删除已复制到新目录的文件并移除日志（幂等） */
  rollbackStorageMigration: (kind: StorageLocationKind) => Promise<void>;
  /** 计算文件或目录的占用字节数（目录递归统计，用于展示存储占用） */
  getPathSize: (path: string) => Promise<number>;
  /** 采集以 rootPid 为根的应用进程树快照（任务管理器面板；CPU 为相对上次采样的占用） */
  listProcessTree: (rootPid: number) => Promise<ProcessSnapshotEntry[]>;
  /** 进程日志采样专用的进程树快照（独立 CPU 基线，不影响任务管理器面板） */
  listProcessTreeForLog: (rootPid: number) => Promise<ProcessSnapshotEntry[]>;
  /** 追加一行进程采样日志（JSONL），超过单文件上限时轮转 */
  appendProcessSamplingLog: (
    dir: string,
    line: string,
    maxBytes: number,
    maxFiles: number,
  ) => Promise<void>;
  /** 结束指定进程树（任务管理器面板的「结束进程」；仅用于应用派生的子进程） */
  killProcessTree: (pid: number) => Promise<void>;
  /** 列出 bash 工具 detach 启动的后台任务（任务管理器「后台任务」页；存活状态实时探测） */
  listDetachedTasks: () => Promise<DetachedTaskInfo[]>;
  /** 终止指定后台任务的整棵进程树；返回 false 表示进程已自行退出 */
  killDetachedTask: (id: string) => Promise<boolean>;
  /** 移除已完成的后台任务记录（连同日志文件一起删除）；仍在运行的任务返回 false */
  forgetDetachedTask: (id: string) => Promise<boolean>;
  /** 批量移除已完成的后台任务记录与日志；返回实际移除的 id（运行中的跳过） */
  forgetDetachedTasks: (ids: string[]) => Promise<string[]>;
  /** 整理本进程内存（仅 Windows 支持）：配合主进程 V8 GC 收缩 OS 工作集 */
  optimizeMemory: () => Promise<MemoryOptimizeResult>;
  /** 修复数据库（runtime=运行库 / archive=归档库）：完整性检查、损坏恢复与压缩 */
  repairDatabase: (kind: DatabaseKind) => Promise<DatabaseRepairResult>;
  /** 优化数据库磁盘占用（runtime=运行库 / archive=归档库）：VACUUM 回收空闲页并截断 WAL */
  optimizeDatabase: (kind: DatabaseKind) => Promise<DatabaseOptimizeResult>;
  /** 备份：预估一次备份的上传量（不写入任何数据） */
  backupPlan: (target: BackupTarget) => Promise<BackupPlan>;
  /** 备份：创建一次备份；keep 为保留份数（1..50，默认 5） */
  backupCreate: (
    target: BackupTarget,
    keep?: number,
  ) => Promise<BackupCreateResult>;
  /** 备份：列出备份目标中已有的备份，按创建时间倒序 */
  backupList: (target: BackupTarget) => Promise<BackupSummary[]>;
  /** 备份：从指定备份恢复 .snowapp（恢复完成后需重启应用） */
  backupRestore: (target: BackupTarget, backupId: string) => Promise<void>;
  /** 备份：删除一份备份并回收不再被引用的数据块 */
  backupDelete: (target: BackupTarget, backupId: string) => Promise<void>;
  /** 备份：读取上次中断的备份 / 删除任务（没有时为 null） */
  backupPendingTask: () => Promise<BackupPendingTask | null>;
  /** 备份：继续上次中断的备份 / 删除任务 */
  backupResumeTask: () => Promise<BackupResumeResult>;
  /** 备份：放弃上次中断的备份 / 删除任务 */
  backupDiscardTask: () => Promise<void>;
  /** 备份：请求取消正在执行的备份；返回是否已受理 */
  backupCancelTask: () => Promise<boolean>;
  /** 备份：返回本地备份根目录的绝对路径 */
  backupLocalRoot: (targetDir: string) => Promise<string>;
  /** 备份 / 恢复任务的当前进度（读取内存状态，供进度条轮询） */
  backupTaskProgress: () => Promise<BackupTaskProgress>;
  /** 备份：读取已保存的 Cloudflare R2 配置 */
  backupGetR2Config: () => Promise<BackupR2Config>;
  /** 备份：保存 Cloudflare R2 配置 */
  backupSetR2Config: (config: BackupR2Config) => Promise<void>;
  /** 备份：测试 Cloudflare R2 连接（凭据与存储桶可用性） */
  backupTestR2Config: (config: BackupR2Config) => Promise<void>;
  /** 备份：读取已保存的腾讯云 COS 配置 */
  backupGetCosConfig: () => Promise<BackupCosConfig>;
  /** 备份：保存腾讯云 COS 配置 */
  backupSetCosConfig: (config: BackupCosConfig) => Promise<void>;
  /** 备份：测试腾讯云 COS 连接 */
  backupTestCosConfig: (config: BackupCosConfig) => Promise<void>;
  /** 备份：读取已保存的阿里云 OSS 配置 */
  backupGetOssConfig: () => Promise<BackupOssConfig>;
  /** 备份：保存阿里云 OSS 配置 */
  backupSetOssConfig: (config: BackupOssConfig) => Promise<void>;
  /** 备份：测试阿里云 OSS 连接 */
  backupTestOssConfig: (config: BackupOssConfig) => Promise<void>;
  /** 扫描本地数据分类的占用（daysList 为需要一并统计的天数档位，如 [7,15,30,90]） */
  scanCleanup: (daysList: number[]) => Promise<CleanupScanResult>;
  /** 删除选中的清理分类数据（maxAgeDays=0 表示删除分类目录下的全部内容） */
  deleteCleanupData: (
    categories: CleanupCategoryId[],
    maxAgeDays: number,
  ) => Promise<CleanupDeleteResult>;
  /** 扫描孤儿项目（已移除项目残留的会话 / 归档 / 快照等） */
  scanOrphanProjects: () => Promise<OrphanProjectScanResult>;
  /** 删除孤儿项目的选中分类数据 */
  deleteOrphanProjectData: (
    targets: OrphanProjectDeleteTarget[],
  ) => Promise<OrphanProjectDeleteResult>;
  /** 探测本机浏览器（Chrome/Edge/Chromium/Firefox）及其配置文件与数据量 */
  browserImportListSources: () => Promise<BrowserImportSource[]>;
  /** 解密并导出指定浏览器配置文件的已保存密码（明文，仅供主进程加密落盘） */
  browserImportPasswords: (
    sourceId: string,
    profile: string,
  ) => Promise<ImportedBrowserPassword[]>;
  /** 解析指定浏览器配置文件的 Cookie（Chrome 系已解密） */
  browserImportCookies: (
    sourceId: string,
    profile: string,
  ) => Promise<ImportedBrowserCookie[]>;
  /** 解析指定浏览器配置文件的书签（明文收藏夹，无需解密） */
  browserImportBookmarks: (
    sourceId: string,
    profile: string,
  ) => Promise<ImportedBrowserBookmark[]>;
  /** 探测本机 Chromium 系浏览器版本（Chrome > Edge > Chromium），用于内置浏览器 UA 对齐 */
  detectLocalBrowserVersion: () => Promise<{
    id: "chrome" | "edge" | "chromium";
    name: string;
    version: string;
  } | null>;
  // ── 内置浏览器访问历史（地址栏补全 / 设置页管理）────────────────────
  /** 记录一次访问（同 URL 累加次数并刷新标题），非 http(s) 返回 false */
  browserHistoryRecord: (url: string, title: string) => Promise<boolean>;
  /** 页面标题迟到更新（只改标题，不计入访问次数） */
  browserHistoryUpdateTitle: (url: string, title: string) => Promise<boolean>;
  /** 地址栏补全检索：按匹配度 + 访问次数 + 最近访问排序 */
  browserHistorySearch: (
    query: string,
    limit: number,
  ) => Promise<BrowserHistoryEntry[]>;
  /** 设置页历史列表（查询过滤 + 分页，返回命中总数） */
  browserHistoryList: (
    query: string,
    offset: number,
    limit: number,
  ) => Promise<BrowserHistoryPage>;
  /** 删除单条历史记录 */
  browserHistoryDelete: (id: string) => Promise<boolean>;
  /** 清空全部历史记录，返回删除数量 */
  browserHistoryClear: () => Promise<number>;
  /** 新标签页常用网站：按主机聚合访问次数排序 */
  browserHistoryTopSites: (limit: number) => Promise<BrowserTopSite[]>;
  // ── Codex 宠物系统 ────────────────────────────────────────────────
  /** 安装 Codex 宠物包（zip），返回安装后的宠物清单 */
  installPetFromZip: (
    zipPath: string,
    builtin?: boolean,
  ) => Promise<PetManifestRecord>;
  /** 列出所有可用宠物（Snow App 安装 + Codex App / Petdex 生态） */
  listInstalledPets: () => Promise<PetManifestRecord[]>;
  /** 卸载 Snow App 安装的宠物 */
  uninstallPet: (petId: string) => Promise<void>;
  // ── 用户脚本（油猴兼容）────────────────────────────────────────────
  /** 列出全部用户脚本 */
  listUserscripts: () => Promise<UserscriptRecord[]>;
  /** 创建用户脚本（raw 含元数据头），返回完整记录 */
  createUserscript: (raw: string) => Promise<UserscriptRecord>;
  /** 更新用户脚本（按 scriptId 覆盖 raw），返回完整记录 */
  updateUserscript: (
    scriptId: string,
    raw: string,
  ) => Promise<UserscriptRecord>;
  /** 删除用户脚本（级联删除其 GM 值） */
  deleteUserscript: (scriptId: string) => Promise<void>;
  /** 启用/禁用用户脚本 */
  setUserscriptEnabled: (scriptId: string, enabled: boolean) => Promise<void>;
  /** 读取脚本文件完整内容（含元数据头） */
  readUserscriptSource: (scriptId: string) => Promise<string>;
  /** 读取脚本的 GM 值 */
  getUserscriptValues: (scriptId: string) => Promise<UserscriptValue[]>;
  /** 写入/更新脚本的 GM 值 */
  setUserscriptValue: (
    scriptId: string,
    key: string,
    value: string,
  ) => Promise<void>;
  /** 删除脚本的 GM 值 */
  deleteUserscriptValue: (scriptId: string, key: string) => Promise<void>;
  // ── 应用插件 ────────────────────────────────────────────────────────
  /** 列出全部已安装插件 */
  listPlugins: () => Promise<PluginRecord[]>;
  /** 发现已启用工具插件的工具清单（按项目作用域，不受会话 `@` 门控） */
  listPluginTools: (projectId?: string) => Promise<PluginToolServerInfo[]>;
  /** 读取项目级插件作用域（JSON 字符串） */
  getPluginsProjectScope: (projectId: string) => Promise<string>;
  /** 设置某插件在某项目内的可用状态 */
  setPluginsProjectPluginEnabled: (
    projectId: string,
    pluginId: string,
    enabled: boolean,
  ) => Promise<void>;
  /** 从本地目录安装（或更新）插件，返回插件记录 */
  installPlugin: (sourceDir: string) => Promise<PluginRecord>;
  /** 拉取插件市场索引 JSON（forceRefresh 为 true 时跳过 Rust 侧缓存） */
  fetchPluginRegistry: (forceRefresh?: boolean) => Promise<string>;
  /** 拉取市场条目下载量统计（GitHub Release 资产 download_count，Rust 侧带缓存） */
  fetchPluginMarketStats: (
    targets: string,
    forceRefresh?: boolean,
  ) => Promise<string>;
  /** 从插件市场下载并安装（或更新）插件（zip 下载 + SHA256 校验） */
  installPluginFromMarket: (
    pluginId: string,
    downloadUrl: string,
    sha256: string,
    sourceUrl: string,
  ) => Promise<PluginRecord>;
  /** 从插件市场下载并安装（或更新）用户脚本（.user.js 下载 + SHA256 校验 + 来源仓库） */
  installScriptFromMarket: (
    scriptId: string,
    downloadUrl: string,
    sha256: string,
    sourceUrl: string,
  ) => Promise<UserscriptRecord>;
  /** 检索 GitHub 上打了 snow-plugins 主题的社区插件仓库（Rust 侧带限流回退与缓存） */
  fetchPluginCommunity: (
    query: string,
    forceRefresh?: boolean,
  ) => Promise<string>;
  /** 解析并安装社区来源（按最新 Release tag 下载不可变快照，无需 token，返回 JSON 结果） */
  resolvePluginCommunitySource: (
    repo: string,
    releaseTag: string,
    token: string,
    selectionJson: string,
  ) => Promise<string>;
  /** 重新读取插件目录中的 plugin.json 并刷新元数据 */
  rescanPlugin: (pluginId: string) => Promise<PluginRecord>;
  /** 启用/禁用插件 */
  setPluginEnabled: (pluginId: string, enabled: boolean) => Promise<void>;
  /** 卸载插件；deleteFiles 为 true 时同时删除插件目录 */
  deletePlugin: (pluginId: string, deleteFiles: boolean) => Promise<void>;
  /** 读取插件目录内的文本文件（入口代码 / 样式 / 语言包） */
  readPluginFile: (pluginId: string, relativePath: string) => Promise<string>;
  /** 读取插件目录内的二进制资源（图标等），返回原始字节 */
  readPluginAsset: (pluginId: string, relativePath: string) => Promise<Buffer>;
  /** 读取插件的持久化 KV 数据 */
  getPluginValues: (pluginId: string) => Promise<PluginStorageValue[]>;
  /** 写入插件的持久化 KV 数据 */
  setPluginValue: (
    pluginId: string,
    key: string,
    value: string,
  ) => Promise<void>;
  /** 删除插件的持久化 KV 数据 */
  deletePluginValue: (pluginId: string, key: string) => Promise<void>;
  /** 插件根目录绝对路径（~/.snowapp/plugins） */
  getPluginsDirectory: () => Promise<string>;
};

/** 本机浏览器源（探测结果）。 */
export type BrowserImportSource = {
  /** "chrome" | "edge" | "chromium" | "firefox" */
  id: string;
  name: string;
  profile: string;
  /** 浏览器登录账号（Chrome: account_info email / Firefox: sync username） */
  accountName: string;
  passwordDb: string;
  cookieDb: string;
  passwordCount: number;
  cookieCount: number;
  bookmarkCount: number;
  note: string;
};

/** 导入的密码（明文仅存在于主进程内存，随即加密落盘）。 */
export type ImportedBrowserPassword = {
  origin: string;
  username: string;
  password: string;
};

/** 导入的 Cookie。 */
export type ImportedBrowserCookie = {
  domain: string;
  path: string;
  name: string;
  value: string;
  expires: number | null;
  httpOnly: boolean;
  secure: boolean;
  sameSite: string;
};

/** 导入的书签（明文收藏夹）。 */
export type ImportedBrowserBookmark = {
  title: string;
  url: string;
  folder: string;
};

/** 访问历史条目（时间戳单位：毫秒）。 */
export type BrowserHistoryEntry = {
  id: string;
  url: string;
  title: string;
  visitCount: number;
  createdAt: number;
  lastVisitAt: number;
};

/** 访问历史分页结果（total 为命中查询的全部条目数）。 */
export type BrowserHistoryPage = {
  items: BrowserHistoryEntry[];
  total: number;
};

/** 新标签页常用网站（按主机聚合，visitCount 为站点总访问次数）。 */
export type BrowserTopSite = {
  url: string;
  host: string;
  title: string;
  visitCount: number;
  lastVisitAt: number;
};

/** Codex 宠物清单（pet.json 解析结果 + 安装位置信息）。 */
export type PetManifestRecord = {
  /** 宠物唯一标识 */
  id: string;
  /** 展示名称 */
  displayName: string;
  /** 宠物描述 */
  description: string;
  /** 精灵图文件名（相对宠物目录） */
  spritesheetFile: string;
  /** 宠物目录绝对路径 */
  dirPath: string;
  /** 精灵图绝对路径 */
  spritesheetPath: string;
  /** 来源："snow"（Snow App 安装）| "codex"（Codex App）| "petdex"（Petdex） */
  source: string;
  /** 精灵图版本：1 = 9 行标准网格，2 = 11 行（Hatch Pet v2） */
  version: number;
  /** 精灵图列数（标准为 8） */
  columns: number;
  /** 精灵图行数 */
  rows: number;
  /** 是否为应用内置宠物（内置宠物不可卸载） */
  builtin: boolean;
};

// ── 用户脚本（油猴兼容）────────────────────────────────────────────

/** 用户脚本完整记录（管理 UI 使用）。 */
export type UserscriptRecord = {
  scriptId: string;
  name: string;
  version: string;
  description: string;
  namespace: string;
  author: string;
  /** `@icon` / `@iconURL` 声明的脚本图标（`lucide:Name`、http(s) URL 或 data URI）。 */
  icon: string;
  enabled: boolean;
  runAt: "document-start" | "document-end" | "document-idle";
  noframes: boolean;
  grant: string[];
  matches: string[];
  includes: string[];
  excludes: string[];
  requires: string[];
  /** 作用域：`browser`（内置浏览器）/ `client`（桌面客户端 UI）/ `all`。 */
  target: "browser" | "client" | "all";
  /** 客户端脚本生效的主内容视图（空 = 全部视图）。 */
  views: string[];
  /** 客户端脚本生效的界面区域。 */
  surfaces: string[];
  /** 生命周期作用域：`global` = 应用启动即常驻。 */
  scope: string;
  /** 是否隔离世界执行（沙箱档）；false = 主世界完全权限档。 */
  sandbox: boolean;
  privacy: string[];
  /** 脚本文件在磁盘上的绝对路径。 */
  filePath: string;
  createdAt: string;
  updatedAt: string;
};

/** webview preload 匹配查询返回项（主进程 userscriptSyncStore 从缓存构造）。 */
export type UserscriptMatchItem = {
  scriptId: string;
  name: string;
  version: string;
  description: string;
  runAt: "document-start" | "document-end" | "document-idle";
  noframes: boolean;
  grant: string[];
  /** @require 声明的外部脚本 URL（主进程负责下载并拼接）。 */
  requires: string[];
  /** GM 值快照：主进程 match 时内嵌，preload 注入后同步读取。 */
  gmValues?: Record<string, string>;
  /** @resource 资源快照（name -> content），主进程 match 时下载内嵌。 */
  resources?: Record<string, string>;
  /** 去除元数据头后的可执行代码。 */
  code: string;
  /** 原始完整内容（含元数据头）。 */
  raw: string;
};

/** GM_* API 的持久化值条目。 */
export type UserscriptValue = {
  key: string;
  value: string;
};

// ── 应用插件 ──────────────────────────────────────────────────────────

/** 工具插件的一个工具（名称 / 描述）。 */
export type PluginToolInfo = {
  name: string;
  originalName: string;
  description: string;
};

/** 工具插件的一个 MCP 服务器及其工具清单（按项目作用域发现）。 */
export type PluginToolServerInfo = {
  pluginId: string;
  serverName: string;
  publicServerName: string;
  tools: PluginToolInfo[];
  error?: string | null;
};

/** 插件完整记录（名称与描述为 JSON 字符串，形如 {"default":"...","zh-CN":"..."}）。 */
export type PluginRecord = {
  pluginId: string;
  name: string;
  description: string;
  version: string;
  author: string;
  homepage: string;
  license: string;
  icon: string;
  renderMode: string;
  /** "plugin"（面板插件）| "oauth"（OAuth 登录插件） */
  kind: string;
  entry: string;
  enabled: boolean;
  installPath: string;
  sourcePath: string;
  manifestJson: string;
  panels: string;
  locales: string;
  styles: string;
  privacy: string[];
  privacyNote: string;
  minAppVersion: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
};

/** 插件持久化 KV 条目。 */
export type PluginStorageValue = {
  key: string;
  value: string;
};
