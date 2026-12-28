import type {
  AutoSendRequest,
  BackgroundRunResult,
  ChatInputSendOptions,
  ChatModelSelection,
  ConversationInputRuntimeState,
  RollbackWorkflowComposerState,
} from "../../chatInput/types";
import type {
  ApiConfigRecord,
  ChatConversationRecord,
  ChatMessageRecord,
  CheckpointFileChange,
  ScheduledTaskRunOptions,
  TokenUsage,
  UserQuestionRequest,
} from "../../../../../preload";
import type { NotificationConversationTarget } from "../../../../../shared/notification";
import type { ImageGenerationTaskStatus } from "../../../../../shared/imageGeneration";
import type {
  NativeToolActivity,
  NativeToolCitation,
} from "../../../../../shared/nativeTools";
import type { Dispatch, SetStateAction } from "react";
import type {
  IncompleteVariant,
  NormalizedInterruptionReason,
  NormalizedRecoveryOutcome,
} from "./responseDisposition";

export type UserQuestionState = {
  questionId: string;
  question: string;
  options: string[];
  status: "waiting" | "answered" | "cancelled";
  selectedOptions: string[];
  customAnswers: string[];
  /** 中断标记：提问未被用户作答就被外部结算（会话中断、处理器销毁、工具
   *  异常结束）。status 同时为 "cancelled"，但与用户主动"取消回答"语义
   *  不同 —— 取消会终止 agent loop，中断后 loop 继续。卡片据此显示
   *  "已中断"终态并停止交互，避免停在"等待回答"且点击无反馈。 */
  interrupted?: boolean;
  /** 撤销标记：用户已作答/拒答，但结算仍处于暂存态（同一批还有其他提问未
   *  作答，agent loop 尚未续上），此时可撤销重答。loop 续上时由运行时清除。 */
  revertable?: boolean;
};

export type HookExecutionStatus =
  "pass" | "warn" | "abort" | "error" | "deny" | "continue" | "needsDecision";

export type HookExecutionRecord = {
  /** The hook type that was triggered (e.g. "onUserMessage", "beforeToolCall"). */
  hookType: string;
  /** Resolved outcome kind from the hook execution. */
  status: HookExecutionStatus;
  /** Number of actions that were executed. */
  executedActions: number;
  /** Number of actions that were skipped. */
  skippedActions: number;
  /** Per-action results from the Rust backend. */
  results: Array<{
    actionType: string;
    success: boolean;
    command?: string | null;
    exitCode?: number | null;
    output?: string | null;
    error?: string | null;
    additionalContext?: string | null;
  }>;
  /** The original block message if the hook blocked the action. */
  blockMessage?: string | null;
  /** Timestamp (epoch ms) when the hook execution completed. */
  timestamp: number;
  /** When the hook is bound to a specific tool call (e.g. beforeSubAgentStart
   *  while a sub-agent activation runs, onSubAgentComplete when it finishes),
   *  the tool call's interactionId.  The renderer uses this to attach the
   *  hook record to the matching tool card instead of the message footer. */
  toolCallInteractionId?: string;
  /** When true, the hook returned a decision JSON and the user must
   *  approve or reject the action before the AI loop can continue. */
  pendingDecision?: boolean;
  /** Human-readable message from the decision JSON's `decision.message`. */
  decisionMessage?: string | null;
  /** Internal identifier for the pending runtime decision. Not serialized. */
  _decisionId?: string;
  /** Internal: resolve function injected by useAgentLoop to unblock the
   *  AI loop when the user clicks approve/reject.  Not serialized, not
   *  part of the public type contract — exists only at runtime. */
  _resolveDecision?: (approved: boolean) => void;
};

export type ToolCorrectionAttemptStatus =
  "running" | "failed" | "succeeded" | "rejected";

export type ToolCorrectionAttempt = {
  /** 1-based correction attempt index. */
  index: number;
  status: ToolCorrectionAttemptStatus;
  /** Arguments proposed by the correction agent. */
  arguments: string;
  /** One-line explanation from the correction agent. */
  reasoning?: string;
  /** Raw failure returned by the executed corrected call. */
  error?: string;
  /** Raw result of the executed corrected call. */
  result?: string;
  startedAt: number;
  finishedAt?: number;
};

export type ToolCorrectionStatus =
  "running" | "succeeded" | "failed" | "abandoned";

export type ToolCorrectionFailureCode =
  "max_attempts" | "model_error" | "not_repairable" | "rejected" | "cancelled";

export type ToolCorrectionState = {
  status: ToolCorrectionStatus;
  attempts: ToolCorrectionAttempt[];
  /** Arguments of the original failed call. */
  originalArguments: string;
  failureCode?: ToolCorrectionFailureCode;
  /** Technical detail of a model/transport failure. */
  failureDetail?: string;
};

export type ToolCallInfo = {
  name: string;
  arguments: string;
  callId?: string;
  interactionId: string;
  status: "pending" | "running" | "completed" | "error";
  result?: string;
  /** 工具失败后由纠错 Agent 修复的过程与结果。运行时实时更新，并随助手
   *  消息落库（按 callId 归档），应用重启后由历史重放恢复用于审计。 */
  correction?: ToolCorrectionState;
  /** Runtime task binding; persisted task snapshots remain the source of truth. */
  imageGenerationTaskId?: string;
  imageGenerationBatchId?: string;
  imageGenerationTaskStatus?: ImageGenerationTaskStatus;
  /** 该只读调用是否命中缓存复用（未重复执行物理调用）。 */
  fromCache?: boolean;
  streamingStdout?: string;
  streamingStderr?: string;
  /** 生图工具（imagegen-generate）流式预览图，按 index 排序。 */
  streamingImages?: Array<{
    index: number;
    mimeType: string;
    data: string;
  }>;
  userQuestion?: UserQuestionState;
  authorizationId?: string;
  authorizationConversationId?: string;
  /** 敏感操作预检查得到的操作主体：授权令牌绑定 subject，拦截提示展示 subject。
   *  kind：command = 会被执行的命令文本；config = 写入会被执行的配置；
   *  protected = 修改敏感规则本身（每次都需用户确认，不走 YOLO 与决策模型托管）。 */
  sensitiveOperation?: {
    subject: string;
    kind: "command" | "config" | "protected";
  };
  sensitiveCommandMatches?: Array<{
    commandId: string;
    pattern: string;
    description: string;
    /** 命令文本中的命中区间（UTF-16 偏移），拦截提示据此高亮关键字。 */
    ranges?: Array<{ start: number; end: number }>;
  }>;
  /** 决策模型辅助：对这条敏感命令的判定（拦截提示与工具卡片共用）。 */
  sensitiveCommandDecision?: {
    /** true = 决策模型认为可以直接放行。 */
    allow: boolean;
    /** 判定理由的分类 key，由渲染层本地化展示。 */
    reason: string;
    /** 模型对判定的置信度（0-1）。 */
    confidence: number;
    /** 风险等级 key（low / medium / high）；为空时不显示等级徽标。 */
    severity?: string;
    /** 风险 score 原值，仅展示。 */
    severityScore?: number;
    /** 参与判定的决策模型名称。 */
    modelName: string;
    /** 会话上下文开关打开时：实际发送的会话消息条数。 */
    contextMessages?: number;
    /** 会话上下文超出预算被截断（判定依据不完整）。 */
    contextTruncated?: boolean;
    /** 开关打开但没有可用上下文，按无上下文判定。 */
    contextEmpty?: boolean;
    /** 偏好学习：判定附带的相似历史选择条数。 */
    preferenceRecords?: number;
    /** 决策模型不可用 / 请求失败的原因：判定无效，已回退人工确认。 */
    error?: string;
  };
  /** 判定由决策模型托管生效（未弹拦截提示，直接放行或拒绝）。待授权项上
   *  同时带 allow=false 时表示托管拒绝已转人工复核（「拒绝时仍让我确认」）。 */
  sensitiveCommandDelegated?: boolean;
  /** 决策模型托管判定拒绝，但用户复核后仍确认执行（覆盖了模型判定）。 */
  sensitiveCommandDenyOverridden?: boolean;
  /** Epoch milliseconds when the tool transitioned to "running".
   *  Used by the Bash tool UI to render a live timeout countdown. */
  startedAt?: number;
  /** UUID assigned by the Rust backend when the bash command runs in
   *  interactive mode (isInteractive=true).  The frontend uses this ID
   *  to send user input to the process stdin via `writeInteractiveStdin`. */
  interactiveSessionId?: string;
  /** UUID assigned by the Rust backend for every bash execution.  The
   *  frontend uses it to kill the subprocess on demand via
   *  `abortToolExecution` (the UI stop button and session aborts), instead
   *  of waiting for the timeout. */
  toolExecutionId?: string;
  /** 后端声明这条执行支持在运行中切换到后台任务（一次性前台进程）。
   *  常驻会话与远程通道不发该标记，卡片不显示「移入后台」。 */
  detachSupported?: boolean;
  /** 后端上报的当前执行阶段：倒计时与看门狗都按阶段起点计时。 */
  executionPhase?: ToolExecutionPhase;
};

export type ToolExecutionPhase = {
  phase: "preparing" | "executing" | "finalizing";
  startedAt: number;
  budgetMs: number;
};

export type ChatConversationMessage = {
  id: string;
  role: "user" | "assistant" | "tool";
  origin?: "user" | "internal" | "unknown";
  content: string;
  thinking?: string;
  /** Thinking-phase duration (ms) for this message, measured by the Rust
   *  backend between the first and the last thinking delta of the stream.
   *  Updated live while streaming, persisted on the message record. */
  thinkingDurationMs?: number;
  /** Thinking-only token count for this message, counted by the Rust
   *  backend with the stream tokenizer. Updated live while streaming,
   *  persisted on the message record. */
  thinkingTokenCount?: number;
  /** Runtime-only flag: true while this message is still receiving thinking
   *  deltas (content has not started / not arrived yet). Drives the live
   *  "thinking" state of the thinking block; never persisted. */
  isThinkingActive?: boolean;
  timestamp: string;
  /** Runtime-only provenance for sub-agent activity; display timestamps are not run boundaries. */
  subAgentRunId?: string;
  status?: "sending" | "sent" | "incomplete" | "error";
  /** 自动执行资格独立于展示状态；仅真实成功终态授予，取消后不可恢复。
   *  不单独持久化，历史加载从原始响应 status 重新计算。 */
  htmlPreviewEligible?: boolean;
  incompleteVariant?: IncompleteVariant;
  interruptionReason?: NormalizedInterruptionReason;
  recoveryOutcome?: NormalizedRecoveryOutcome;
  /** Redacted provider diagnostic; generated content is never an error reason. */
  failureReason?: string;
  responseId?: string;
  model?: string;
  toolCalls?: ToolCallInfo[];
  nativeToolActivities?: NativeToolActivity[];
  nativeToolCitations?: NativeToolCitation[];
  toolCallId?: string;
  toolName?: string;
  isRetrying?: boolean;
  retryAttempt?: number;
  retryError?: string;
  /** 最近一次重试的退避时长（毫秒），驱动重试提示的倒计时。运行时状态，不落库。 */
  retryBackoffMs?: number;
  /** 本轮退避的起始时刻（epoch ms）：倒计时以它为基准，切换会话导致重试提示
   *  重新挂载时按剩余时间续算，而不是从头重新倒计时。运行时状态，不落库。 */
  retryBackoffStartedAt?: number;
  /** File-system checkpoint id created when the user sent this message.
   *  Used by rollback to restore the working directory to its pre-AI state. */
  checkpointId?: string;
  isContextCompaction?: boolean;
  /** 该消息的 id 是从旧 id 迁移来的（首轮响应落库后，用户消息的前端临时
   *  id 被替换为数据库 id，见 remapPersistedUserMessageIds）。仅为渲染层
   *  标记：ChatMessageList 据此把新 id 映射回原渲染 key，消息不重新挂载；
   *  从不持久化。 */
  idRemappedFrom?: string;
  /** 对应的数据库消息 id（助手消息前端 id 与库 id 不同，落库后回填）；
   *  消息窗口裁剪据此确定向前翻页的游标。运行时字段，不持久化。 */
  recordId?: string;
  /** Hook execution records for this message (e.g. onUserMessage hooks
   *  executed before the message was sent to the AI).  Stored on the user
   *  message so the UI can render what hooks ran and their outcomes. */
  hookExecutions?: HookExecutionRecord[];
};

export type UpsertedConversation = {
  record: ChatConversationRecord;
  timestamp: number;
};

/** Unified diff text captured for a file change, consumed by the "view
 *  diff" action of the file-changes panel. For creates the patch shows the
 *  full file content (empty file -> content); for edits it shows the
 *  searchContent -> replaceContent replacement region with context lines. */
export type FileChangeDiff = {
  patch: string;
  isBinary?: boolean;
};

/** Coverage evidence is independent of whether any changed file was observed. */
export type FileChangeCoverageRecord = {
  coverage: "scoped" | "partial" | "unavailable";
  reasons: string[];
  source: "filesystem" | "terminal";
  root: string | null;
  timestamp: number;
  agent: "main" | "sub";
  subAgentName?: string;
};

export type FileChangeRecord = {
  /** Canonical response path for v1; legacy records retain the supplied path. */
  filePath: string;
  fileKey?: string;
  source?: "filesystem" | "terminal";
  root?: string | null;
  kind: "create" | "edit" | "delete";
  /** Whether the change was made by the main agent loop or by a sub-agent
   *  running inside this conversation. */
  agent: "main" | "sub";
  /** Sub-agent display name, present when agent === "sub". */
  subAgentName?: string;
  /** Epoch milliseconds when the tool call completed successfully. */
  timestamp: number;
  /** Diff payload for the "view changes" action; absent when unavailable
   *  (e.g. the tool arguments carried no content). */
  diff?: FileChangeDiff;
  /** 回滚链计算出的增删行数（摘要阶段由 Rust 统计，无需 diff 文本）。 */
  lineStats?: { additions: number; deletions: number };
  /** 回滚链来源：存在时「查看变更」按页从检查点服务读取明细（path 为链上路径）。 */
  checkpointSource?: { checkpointIds: string[]; workDir: string; path: string };
};

export type SubAgentSessionEvent = {
  parentConversationId: string;
  conversationId: string;
  agentId: string;
  agentName: string;
  /** Activation summary supplied by the parent agent; doubles as the
   *  sub-agent conversation's title and summary (sidebar list label). */
  summary: string;
  /** 运行终态。 */
  status: "running" | "completed" | "failed" | "cancelled";
  timestamp: number;
  /** The interactionId of the parent tool call that activated this sub-agent.
   *  Used to match the event to the correct SubAgentToolCall UI when multiple
   *  sub-agents run in parallel with the same agentId. */
  toolCallInteractionId?: string;
};

export type VisionAnalysisState = {
  /** describing = 调用外挂视觉 API 中；cached = 命中 blake3 缓存直接复用；
   *  done = 全部图片文本化完成；error = 文本化失败（请求将失败）；
   *  cancel = 请求被用户中断，文本化提前结束（渲染进程据此清除状态卡）。 */
  phase: "describing" | "cached" | "done" | "error" | "cancel";
  /** 当前已处理的图片序号（1 起）。 */
  index: number;
  /** 本次消息中需要文本化的图片总数。 */
  total: number;
  /** 外挂视觉模型名（配置了才带）。 */
  model?: string;
  /** phase === "error" 时的错误信息。 */
  error?: string;
};

/** 已加载数据库记录的轻量元数据：分页游标与窗口裁剪只需要 id / role，
 *  正文、工具调用 JSON 等已解析进 messages，不再重复驻留内存。 */
export type MessageRecordRef = Pick<ChatMessageRecord, "id" | "role">;

export type ConversationSessionState = {
  messages: ChatConversationMessage[];
  messageRecords: MessageRecordRef[];
  summary: string;
  isStreaming: boolean;
  isAborting: boolean;
  /** True when the user paused the agent loop. The loop checks this at the
   *  start of each iteration and blocks until resumed or cancelled. */
  isPaused: boolean;
  isLoadingOlderMessages: boolean;
  hasMoreMessages: boolean;
  /** 消息窗口被裁剪后的向前翻页游标（库 id，取 id < 游标的记录）；
   *  缺省时退回 messageRecords[0].id。 */
  olderCursorId?: string;
  /** 每成功写入一页更早历史 +1。 */
  olderPageVersion?: number;
  isInitialHistoryLoaded: boolean;
  /** 会话缓存 TTL 的计时基准（Date.now() 毫秒时间戳）：查看会话或消息更新时刷新。 */
  lastAccessedAt: number;
  tokenUsage: TokenUsage | null;
  directoryId?: string;
  hasNewContent: boolean;
  forkedFromConversationId?: string;
  forkMessageCount?: number;
  /** Real-time token probe for the current agent-loop iteration.
   *  Reset to 0 when a new iteration starts; updated on every streaming
   *  chunk (content, thinking, and tool-call arguments) by the Rust
   *  backend via `ResponsesApiStreamChunk.streamTokenCount`. */
  streamTokenCount: number;
  /** Elapsed milliseconds since the streaming request started.
   *  Updated on every streaming chunk by the Rust backend. */
  streamElapsedMs: number;
  /** Time to first token in milliseconds. 0 until the first content
   *  or thinking delta arrives, then frozen for the iteration. */
  streamTtftMs: number;
  /** TTFT of the first model iteration in the active run. */
  runTtftMs: number;
  /** 本次 run 所有模型请求的 TTFT 之和与请求数（平均 TTFT = 总和 / 次数）。 */
  runTtftSumMs: number;
  runRequestCount: number;
  /** First checkpoint in the conversation, used as the cumulative diff baseline. */
  baselineCheckpointId?: string;
  /** Wall-clock timestamp (Date.now()) captured once when an agent loop
   *  starts, used by StreamMetrics to drive an accumulating elapsed timer
   *  that survives conversation switches between parallel streaming
   *  sessions. Reset to 0 when the loop finishes (normal end, abort, or
   *  rollback). Independent of the backend's per-iteration streamElapsedMs
   *  (which resets on every new createResponseStream call). */
  streamStartedAt: number;
  /** Cumulative token usage across every model iteration of the current run
   *  (each response.tokenUsage covers a single request). Reset to null when
   *  a new run starts; accumulated into `conversationTokenUsage` at run end. */
  runTokenUsage: TokenUsage | null;
  /** Whole-conversation cumulative token usage: every finished run's
   *  runTokenUsage is added here (mirrors the persisted run_* columns).
   *  Used by the run summary bar after the loop ends. */
  conversationTokenUsage: TokenUsage | null;
  lastRunDurationMs: number;
  /** Whole-conversation cumulative TTFT sum (ms) and the request count that
   *  produced it (mirrors the persisted run_ttft_sum_ms / run_request_count
   *  columns). The run summary bar shows sum / count. */
  conversationTtftSumMs: number;
  conversationRequestCount: number;
  /** External-vision textify progress, driven by `ResponsesApiStreamChunk.
   *  visionStatus` events. Set while the backend describes user images with
   *  the external vision model; cleared when the textify pass finishes
   *  (phase done/error) so the intermediate status card disappears. */
  visionAnalysis?: VisionAnalysisState;
  /** Present when this conversation was created by a scheduled task firing.
   *  Rendered as an informational banner at the top of the message list so
   *  the user can see which task triggered the run and when. */
  triggeredByTask?: {
    /** The scheduled task's display name. */
    name: string;
    /** ISO timestamp (UTC) when the task fired. */
    triggeredAt: string;
  };
};

export type ConversationSessionRef = {
  streamId: string | null;
  /**
   * The in-flight `createResponseStream` promise. Resolved after the Rust
   * backend finishes `store_chat_exchange`. Rollback awaits this before
   * issuing delete/truncate to avoid concurrent write-transaction races.
   */
  streamPromise: Promise<unknown> | null;
  /**
   * The in-flight `generateConversationSummary` promise. Resolved after the
   * backend finishes `update_conversation_summary`. Rollback awaits this
   * before issuing delete/truncate to avoid concurrent write-transaction races.
   */
  summaryPromise: Promise<unknown> | null;
  isSending: boolean;
  /** Captured configuration and user instructions belonging to the active run. */
  activeSendOptions?: ChatInputSendOptions;
  activeTaskMessages?: {
    role: "user";
    content: string;
    origin?: "user" | "internal" | "unknown";
  }[];
  isAbortRequested: boolean;
  /**
   * Generation counter incremented on every handleSendMessage and
   * handleAbort invocation. runAgentLoop captures the value at start
   * and treats a mismatch as a cancellation signal — this prevents
   * stale loops from continuing after isAbortRequested is reset by a
   * new send (the race window that occurs when aborting during tool
   * execution).
   */
  runId: number;
  /** Latest values reported by the current model iteration. */
  iterationTokenCount: number;
  iterationElapsedMs: number;
  directoryId?: string;
  /** Runtime-only analysis root captured for this session; not an authorization scope. */
  analysisWorkspaceRoot?: string;
  checkpointIds: string[];
  /** Conversation ids of sub-agent sessions spawned by this conversation.
   *  Used to propagate an abort from the main flow down to every running
   *  sub-agent (and, recursively, their own sub-agents). */
  childSubAgentIds: Set<string>;
  /** 本次 run 的累计 token 用量（ref 同步镜像，供收尾持久化读取；
   *  state 的 runTokenUsage 因 setState 异步可能滞后一个渲染周期）。 */
  runTokenUsage: TokenUsage | null;
  /** 本次 run 的墙钟总耗时 ms（ref 同步镜像）。 */
  lastRunDurationMs: number;
  /** 本次 run 的 TTFT 总和与请求数（ref 同步镜像，供收尾持久化读取）。 */
  runTtftSumMs: number;
  runRequestCount: number;
  /** 本轮 run 起点（ref 镜像，不随 UI state 回收丢失；0/缺省表示未运行）。 */
  runStartedAt?: number;
  /** Whether WorkTree Mode was active when this session was last used. */
  worktreeMode: boolean;
  /** WorkTree id bound or pending for this session. */
  worktreeId?: string | null;
  /** 后台新建的会话（定时任务触发，不切换视图）：不继承也不清理新会话视图
   *  的一次性状态（预选工作树、回滚新会话状态等）。随迁移一并保留。 */
  startedInBackground?: boolean;
  /** Whether WorkFlow Mode was active when this session was last used. */
  workflowMode: boolean;
  /** 蜂群模式（会话级，与 goal/workflow 互斥）。 */
  swarmMode: boolean;
  /** Whether Goal Mode was active when this session was last used. */
  goalMode: boolean;
  /** Goal Mode token budget in effect for this session (per-conversation
   *  override when set, otherwise the global default at session creation).
   *  A value <= 0 means unlimited (no budget section is injected into the
   *  Goal Mode system prompt). */
  goalModeTokenBudget: number;
  /** Set once a sub-agent conversation's run has ended (completed, failed or
   *  cancelled). A terminated sub-agent conversation is read-only: the input
   *  box is hidden and handleSendMessage refuses to start a new loop in it.
   *  Only meaningful for sub-agent sessions; absent for main conversations. */
  subAgentTerminated?: boolean;
  /** 用户在子代理/WorkFlow 节点运行中点击"立即发送"暂存的消息。会话循环
   *  被 handleAbort 中断退出时（子代理见 subAgentActivation 收尾的
   *  runForceSendLoop；WorkFlow 节点见 workflowRunner executeNode 的
   *  force-send 循环）若检测到该数组非空，则在原会话内启动新回合处理
   *  这些消息（"强行发送给谁就是谁"），而不是转交父会话/主流程。 */
  forceSendMessages?: { text: string; options: ChatInputSendOptions }[];
  forceSendAbort?: boolean;
};

/** Global Goal/WorkTree/WorkFlow Mode defaults loaded from persisted settings. These are
 *  the values new/never-configured conversations inherit. They are only
 *  mutated by explicit user toggles — never by conversation switches — so
 *  each conversation's mode stays fully isolated. */
export type GlobalModeDefaults = {
  goalMode: boolean;
  worktreeMode: boolean;
  workflowMode: boolean;
  swarmMode: boolean;
  goalModeTokenBudget: number;
};

/** Per-session pause controller stored in pauseControllerRef. When `paused`
 *  is true, the agent loop awaits on `resolve` before proceeding to the next
 *  iteration. `resolve` is set back to null once the promise is settled. */
export type PauseController = {
  paused: boolean;
  resolve: (() => void) | null;
};

export type RollbackTodoItem = {
  id: string;
  content: string;
  status: string;
};

/** 回滚将被清理的项目记忆（弹窗清单用，memoryId 供确认后批量删除）。 */
export type RollbackMemoryItem = {
  memoryId: string;
  title: string;
  kind: string;
};

export type RollbackMode = "conversation-only" | "conversation-and-files";

export type RollbackConversationState = ConversationInputRuntimeState & {
  goalMode: boolean;
  worktreeMode: boolean;
  workflowMode: boolean;
  swarmMode: boolean;
  goalModeTokenBudget: number;
};

export type CompactionResult = {
  content: string;
  checkpointId?: string;
  /**
   * 压缩前最后一条非压缩用户消息（任务原文）。自动压缩后与 handoff
   * 一起在恢复请求中重新注入，防止 AI 因摘要丢失任务/TODO 状态而忘记任务。
   */
  protectedMessages?: {
    role: "user";
    content: string;
    origin?: "user" | "internal" | "unknown";
  }[];
  /** 后台压缩：压缩后上下文的估算 token（交接文档长度）。 */
  contextTokens?: number;
};

/** 后台（异步）压缩参数：压缩不占用会话流，AI 循环不等待。 */
export type BackgroundCompactionOptions = {
  /** 本轮尚未落库的请求消息：工具结果交给摘要，并用于任务原文去重与卡片定位。 */
  requestMessages: {
    role: "user" | "assistant" | "system" | "developer" | "tool";
    content: string;
    origin?: "user" | "internal" | "unknown";
    toolResultsJson?: string;
  }[];
  /** 压缩请求已发出（或提前结束）时回调。 */
  onStarted: () => void;
  /** 压缩流 id 就绪：中断会话时据此停止压缩。 */
  onStreamId: (streamId: string) => void;
  /** 会话已中断：压缩静默作废，不提示失败。 */
  isCancelled: () => boolean;
};

export type RollbackPreview = {
  /** 单调递增的回滚请求号，用于丢弃跨会话切换后迟到的异步预览。 */
  requestId: number;
  /** 发起回滚时的会话键；确认阶段禁止重新读取当前活动会话。 */
  sessionKey: string;
  messageId: string;
  messageContent: string;
  /** 回滚目标及其后续用户消息的文件变更。 */
  changes: CheckpointFileChange[];
  /** 回滚目标及其后续用户消息按持久化顺序排列的检查点；恢复时由 Rust 侧
   *  合并整条链，顺序不影响结果。 */
  checkpointIds: string[];
  workDir?: string;
  /** 回滚首条消息后恢复到 pending 会话的项目目录。 */
  directoryId?: string;
  convId?: string;
  responseId?: string;
  /**
   * 持久化用户消息 ID（数据库 snowflake id）作为截断边界。失败/中断轮次的
   * assistant 消息没有 provider responseId，只能用它自己的用户消息 ID 从
   * 数据库中删除该轮及之后的消息。
   */
  persistedMessageId?: string;
  /** 回滚删除首条消息后，新会话需要继承的会话级配置。 */
  rollbackConversationState: RollbackConversationState;
  isFirstMessage: boolean;
  isContextCompaction: boolean;
  todoItems: RollbackTodoItem[];
  /** 被回滚轮次（含级联节点会话）保存的项目记忆，用户可选清理。 */
  memoryItems: RollbackMemoryItem[];
  /** 被回滚轮次关联的 WorkFlow 数量（UI 提示用）。 */
  workflowFlowCount: number;
  /** WorkFlow flow 级文件检查点（flow 首节点执行前拍摄）。回滚时与
   *  checkpointIds 合并恢复，撤销节点对工作区的文件改动。 */
  flowCheckpointIds: string[];
  /** 将随回滚级联删除的 WorkFlow 节点会话 id（内存槽位清理用）。 */
  workflowNodeIds: string[];
  /** 持久化截断失败时的错误信息（界面消息保持原样并重新显示预览）。 */
  error?: string;
  /** Captured at handleRollback time so confirmRollback can await it. */
  streamPromise: Promise<unknown> | null;
  /** Captured at handleRollback time so confirmRollback can await it. */
  summaryPromise: Promise<unknown> | null;
};

/** 决策模型对命中敏感规则的命令的判定（供拦截提示与工具卡片展示）。 */
export type SensitiveCommandDecisionInfo = {
  /** true = 决策模型认为可以直接放行。 */
  allow: boolean;
  /** 判定理由的分类 key，由渲染层本地化展示。 */
  reason: string;
  /** 模型对判定的置信度（0-1）。 */
  confidence: number;
  /** 风险等级 key（low / medium / high）；为空时不显示等级徽标。 */
  severity?: string;
  /** 风险 score 原值，仅展示。 */
  severityScore?: number;
  /** 参与判定的决策模型名称。 */
  modelName: string;
  /** 会话上下文开关打开时：实际发送的会话消息条数。 */
  contextMessages?: number;
  /** 会话上下文超出预算被截断（判定依据不完整）。 */
  contextTruncated?: boolean;
  /** 开关打开但没有可用上下文，按无上下文判定。 */
  contextEmpty?: boolean;
  /** 偏好学习：判定附带的相似历史选择条数。 */
  preferenceRecords?: number;
  /** 决策模型不可用 / 请求失败的原因：判定无效，已回退人工确认。 */
  error?: string;
};

export type ToolAuthorizationDecision =
  | {
      status: "approved";
      sensitiveCommandConfirmed?: boolean;
      /** 已确认的敏感操作主体：执行前据此签发一次性授权令牌。 */
      sensitiveSubject?: string;
      /** 决策模型判定（托管放行时携带，工具卡片据此展示判定情况）。 */
      sensitiveCommandDecision?: SensitiveCommandDecisionInfo;
      /** 判定由决策模型托管生效（未弹拦截提示）。 */
      sensitiveCommandDelegated?: boolean;
    }
  | {
      status: "rejected";
      reason: string;
      /** 决策模型判定（托管拒绝或人工确认前已判定时携带）。 */
      sensitiveCommandDecision?: SensitiveCommandDecisionInfo;
      /** 判定由决策模型托管生效（未弹拦截提示）。 */
      sensitiveCommandDelegated?: boolean;
      /** 用户是否主动填写了拒绝理由（UI 层信号）。 */
      userProvidedReason?: boolean;
      /** 拒绝理由是否作为工具结果回传 AI 并继续 Loop（而不是终止 AI 流程）：
       *  - 用户主动填写了拒绝理由；
       *  - 敏感命令被拒绝（用户点「拒绝」，或决策模型托管判定拒绝）——
       *    敏感命令门禁只否决这一条命令，任何情况下都不中断 AI 流程。
       *  为 false 或缺失时（普通工具授权被直接拒绝 / 中断 / hook abort），
       *  全部拒绝则终止 AI 流程。 */
      reasonForModel?: boolean;
    };

/**
 * 该拒绝是否继续 AI 流程（把拒绝理由作为工具结果回传给模型）。
 * 只有「用户直接拒绝普通工具授权（没填理由）/ 中断 / hook abort」才会
 * 终止 AI 流程，敏感命令的拒绝不在其中。
 */
export const rejectionKeepsAiFlow = (
  decision: ToolAuthorizationDecision,
): boolean =>
  decision.status === "rejected" && decision.reasonForModel === true;

export type PendingToolAuthorization = {
  toolCall: ToolCallInfo;
  resolve: (decision: ToolAuthorizationDecision) => void;
};

export type PendingUserQuestion = {
  sessionKey: string;
  interactionId: string;
  resolve: (resultJson: string) => void;
  reject: (error: Error) => void;
  /** 已结算但尚未回传给 agent loop 的暂存答案：同一批还有提问未作答时，
   *  先暂存（用户可撤销重答），等最后一个提问结算后再统一 resolve。 */
  stagedSettlement?: UserQuestionSettlement;
};

/** 提问的结算结果（回答或拒答），也是回传给 agent loop 的工具结果载荷。 */
export type UserQuestionSettlement = {
  cancelled: boolean;
  answers: string[];
  selectedOptions: string[];
  customAnswers: string[];
};

/** 用户在提问工具卡片上未提交的交互草稿（按 questionId 索引）。卡片因会话
 *  切换等场景重挂载时，用草稿恢复已勾选的选项与自定义回答。 */
export type UserQuestionDraft = {
  selectedOptions: string[];
  customAnswers: string[];
};

export type PendingHookDecision = {
  sessionKey: string;
  resolve: (approved: boolean) => void;
};

export type UserQuestionTarget = {
  sessionKey: string;
  assistantMessageId: string;
};

export type PendingQueueItem = {
  /** User input text; peer messages use durable run messaging instead. */
  text: string;
  options: ChatInputSendOptions;
  /** A steer belongs to this generation, never to a later replacement run. */
  steeringRunId?: number;
};

export type ConversationNotificationContext = {
  conversationId: NotificationConversationTarget["conversationId"] | undefined;
  directoryId: NotificationConversationTarget["directoryId"] | undefined;
};

export type NotifyAiCompleteOptions = ConversationNotificationContext & {
  title: string | undefined;
};

export type NotifySensitiveCommandOptions = ConversationNotificationContext & {
  toolName: string;
};

export type NotifyUserInteractionOptions = ConversationNotificationContext & {
  reason: string;
};

/** Ref value type compatible with React's MutableRefObject */
export type RefValue<T> = { current: T };

/** Shared context passed to all sub-hooks */
export type ConversationContextValue = {
  // Params
  directoryId?: string;
  directoryPath?: string;

  // State values
  sessions: Record<string, ConversationSessionState>;
  activeConversationId: string | undefined;
  conversationVersion: number;
  /** 侧边栏会话列表刷新信号（置顶/删除/重命名等显式操作后 +1）。
   *  与 conversationVersion 解耦：AI 响应迭代不会触发列表全量重拉。 */
  conversationListVersion: number;
  /** 侧边栏树形数据刷新信号（workflow 节点 / 子代理会话创建与状态变化后 +1）。
   *  与 conversationListVersion 解耦：节点与子代理变化只重查树形数据，
   *  不重拉主会话列表，避免整个会话区域闪一次 loading。 */
  conversationTreeVersion: number;
  upsertedConversation: UpsertedConversation | null;
  /** All sub-agent session events keyed by sub-agent conversationId. Multiple
   *  parallel sub-agents each keep their own entry so the UI can match every
   *  SubAgentToolCall to the correct live session. */
  subAgentSessionEvents: Record<string, SubAgentSessionEvent>;
  /** Live ref mirror of subAgentSessionEvents for async closures (agent
   *  loops, sub-agent teammate communication) that must read the freshest
   *  sub-agent status without React state staleness. */
  subAgentSessionEventsRef: RefValue<Record<string, SubAgentSessionEvent>>;
  /** File changes recorded during this renderer session, keyed by
   *  conversationId. The main conversation collects both its own changes
   *  (agent: "main") and — via childSubAgentIds — every sub-agent's changes
   *  (agent: "sub"). Records are filled live by the tool-execution pipeline
   *  and re-hydrated from persisted history when a conversation is opened. */
  fileChangeCoverage: Record<string, FileChangeCoverageRecord[]>;
  recordFileChangeCoverage: (
    conversationId: string,
    record: FileChangeCoverageRecord,
  ) => void;
  mergeFileChangeCoverage: (
    conversationId: string,
    records: FileChangeCoverageRecord[],
  ) => void;
  fileChangeStats: Record<string, FileChangeRecord[]>;
  /** Merge pre-built records into a conversation's stats, de-duplicating by
   *  (filePath, kind, timestamp, agent). Used to re-hydrate stats from
   *  persisted history after a restart or when reopening a conversation. */
  mergeFileChangeStats: (
    conversationId: string,
    records: FileChangeRecord[],
  ) => void;
  /** Conversation ids whose file-change stats have already been re-hydrated
   *  from persisted history during this renderer session. Guards against
   *  repeated sub-agent scans when the same conversation is reopened. */
  fileChangeStatsHydratedRef: RefValue<Set<string>>;
  streamingConversationIds: Set<string>;
  completedConversationIds: Set<string>;
  pendingUserQuestionConversationIds: Set<string>;
  attentionRequiredConversationIds: Set<string>;
  isLoadingInitialHistory: boolean;
  draftToRestore: string | null;
  /** 回滚编排提交消息时回填编排器的一次性状态（编排图无法写进输入框）。 */
  rollbackWorkflowComposer: RollbackWorkflowComposerState | null;
  rollbackPreview: RollbackPreview | null;
  /** 首条消息回滚删除后创建新会话时的一次性状态标识。 */
  rollbackNewChatState: RollbackConversationState | null;
  /** True when the user explicitly clicked "New chat" while a pending or
   *  active session was still streaming. The UI should show the empty
   *  greeting instead of falling back to the pending session, and the
   *  agent loop must NOT auto-switch back to the migrated conversation. */
  newChatRequested: boolean;
  /** Monotonically increasing renderer lifecycle generation. Incremented on
   *  every handleNewChat so a fresh ChatInput instance is created even when
   *  multiple new chats share the same pending conversation key. */
  newChatGeneration: number;
  /** 聊天视图身份 key：真实 conversationId，或新会话视图的 "new-chat"。
   *  与 activeConversationId 唯一的区别：pending 会话迁移为真实 ID 时不
   *  变化（setActiveId 传 preserveViewKey），避免 chat-area / ChatInput 因
   *  key 变化整体重建（页面闪一下、输入框失焦）。 */
  sessionViewKey: string;
  yoloMode: boolean;
  isUpdatingYoloMode: boolean;
  /** 精简模式（全局开关）：启用后禁用 Browser / App Control / Terminal Control
   *  MCP 服务以节约上下文。 */
  liteMode: boolean;
  isUpdatingLiteMode: boolean;
  goalMode: boolean;
  isUpdatingGoalMode: boolean;
  worktreeMode: boolean;
  isUpdatingWorktreeMode: boolean;
  workflowMode: boolean;
  isUpdatingWorkflowMode: boolean;
  swarmMode: boolean;
  isUpdatingSwarmMode: boolean;
  goalModeTokenBudget: number;
  /** 无会话时预选的 WorkTree ID，新会话发送首条消息时自动完成绑定。 */
  pendingWorktreeId: string | null;
  setPendingWorktreeId: (worktreeId: string | null) => void;
  /** 各会话的待授权工具列表（按会话隔离）。主视图读 pendingToolAuthorizations
   *  （= 当前激活会话的切片）；会话面板读自己会话的切片。 */
  pendingToolAuthorizationsBySession: Record<string, ToolCallInfo[]>;
  setPendingToolAuthorizationsBySession: Dispatch<
    SetStateAction<Record<string, ToolCallInfo[]>>
  >;
  /** 被会话面板钉住的会话 key：缓存 TTL 回收与释放跳过它们。 */
  pinnedSessionKeysRef: RefValue<Set<string>>;
  /** 各会话的待发送队列显示镜像（会话面板据此渲染队列；主视图读
   *  activePendingMessages）。 */
  pendingQueueMirrors: Record<string, PendingQueueMirror>;
  setPendingQueueMirrors: Dispatch<
    SetStateAction<Record<string, PendingQueueMirror>>
  >;
  /** WorkTree 模式已开启但未绑定工作树时的内置提示文案（非空即弹出）。 */
  worktreeModeNotice: string | null;
  setWorktreeModeNotice: (message: string | null) => void;
  pendingToolAuthorizations: ToolCallInfo[];
  activePendingMessages: string[];
  compactionPreview: string;
  compactionError: string | null;
  isCompacting: boolean;
  /** Conversation currently running a compaction (auto or manual). The
   *  compaction preview/error UI is only shown for this conversation so it
   *  does not bleed into other conversations after a switch. */
  compactingConversationId: string | null;
  /** 正在后台（异步）压缩的会话。 */
  backgroundCompactingIds: string[];

  // Refs
  sessionsRefData: RefValue<Map<string, ConversationSessionRef>>;
  activeConversationIdRef: RefValue<string | undefined>;
  /** One-shot target directory for the next manual new-chat send. Set by
   *  handleNewChat(directoryId) (e.g. starting a chat for a specific project
   *  from the Git branch selector) and consumed by handleSendMessage so the new
   *  PENDING session is created in the target project instead of the currently
   *  active one. Background conversations carry their target in the send
   *  options and never touch it. */
  pendingDirectoryIdRef: RefValue<string | undefined>;
  selectionRequestIdRef: RefValue<number>;
  /** In-flight initial history loads keyed by conversationId. Selections of
   *  the same conversation share a single load so switching away and back
   *  while a load is pending does not trigger a duplicate full re-fetch. */
  historyLoadPromisesRef: RefValue<Map<string, Promise<void>>>;
  loadingOlderConversationIdsRef: RefValue<Set<string>>;
  conversationCacheTtlMsRef: RefValue<number>;
  sessionsRef: RefValue<Record<string, ConversationSessionState>>;
  /** Ref mirror of newChatRequested for use inside async agent-loop closures
   *  that cannot read the latest React state directly. */
  newChatRequestedRef: RefValue<boolean>;
  /** 新会话槽位序号：每次显式新建会话递增，分配独立的 __pending__:N key。
   *  上一个新会话的流式 run 仍占用旧槽位时，新会话发送立即获得新槽位并行运行。 */
  pendingSessionSeqRef: RefValue<number>;
  /** 当前视图的会话 key：真实 conversationId，或当前 pending 槽位 key
   *  （activeConversationId 为 undefined 时）。由 setActiveId 同步维护，
   *  供异步闭包（abort/pause/withdraw/rollback/授权等）读取最新视图会话。 */
  activeSessionKeyRef: RefValue<string | undefined>;
  pendingQueueRef: RefValue<Map<string, PendingQueueItem[]>>;
  /** pending 槽位 -> 迁移后的真实 conversationId。侧边栏据此把新会话的
   *  真实记录替换到它自己的占位项上（而非任意第一个 pending 占位）。 */
  pendingToRealConversationIdRef: RefValue<Map<string, string>>;
  /** 按会话保存的输入草稿（conversationId -> 序列化 segments 字符串，含
   *  文本/图片 chip 等）。切换会话或新建会话时 ChatInput 会因
   *  isLoadingInitialHistory 卸载，草稿存这里避免输入丢失；用 ref 存储
   *  避免每次输入触发全局重渲染。key 归一化：conversationId 为空时使用
   *  PENDING_SESSION_KEY（新会话草稿，发送成功后清除）。 */
  inputDraftsRef: RefValue<Record<string, string>>;
  /** 当前会话输入区的模型、配置文件和运行时覆盖值，用于回滚首条消息时冻结状态。 */
  runtimeInputStateRef: RefValue<Record<string, ConversationInputRuntimeState>>;
  handleSendMessageRef: RefValue<
    (message: string, options: ChatInputSendOptions) => void
  >;
  performCompactionRef: RefValue<
    (
      conversationId: string,
      model?: string,
      isAuto?: boolean,
      subAgentConfigProfile?: string,
      apiProfile?: string,
      subAgentToolsJson?: string,
      subAgentSystemPrompt?: string,
      thinkingStrength?: string,
      responsesFastMode?: string | null,
      background?: BackgroundCompactionOptions,
    ) => Promise<CompactionResult | null>
  >;
  yoloModeRef: RefValue<boolean>;
  goalModeRef: RefValue<boolean>;
  worktreeModeRef: RefValue<boolean>;
  pendingWorktreeIdRef: RefValue<string | null>;
  workflowModeRef: RefValue<boolean>;
  swarmModeRef: RefValue<boolean>;
  /** Global Goal/WorkTree/WorkFlow Mode defaults (persisted settings). New and
   *  never-configured conversations inherit these; switches never write them. */
  globalModeDefaultsRef: RefValue<GlobalModeDefaults>;
  alwaysApprovedToolsRef: RefValue<Set<string>>;
  pendingToolAuthorizationRef: RefValue<Map<string, PendingToolAuthorization>>;
  pendingUserQuestionRef: RefValue<Map<string, PendingUserQuestion>>;
  pendingHookDecisionRef: RefValue<Map<string, PendingHookDecision>>;
  userQuestionTargetRef: RefValue<Map<string, UserQuestionTarget>>;
  /** Fetches an API config fresh from storage. Called at each auto-compaction
   *  decision point so user edits to the config (e.g. the auto-compress
   *  threshold) take effect immediately without a restart. When `profileName`
   *  is given, the matching profile is returned (falling back to the active
   *  config); otherwise the active config is returned. Sub-agents pass their
   *  configured profile so the threshold matches their real context window. */
  getActiveApiConfig: (profileName?: string) => Promise<ApiConfigRecord | null>;
  /** Per-session pause controllers. Each entry controls whether the agent
   *  loop for that session should block before its next iteration. */
  pauseControllerRef: RefValue<Map<string, PauseController>>;

  // State setters
  setSessions: Dispatch<
    SetStateAction<Record<string, ConversationSessionState>>
  >;
  setActiveConversationId: Dispatch<SetStateAction<string | undefined>>;
  setConversationVersion: Dispatch<SetStateAction<number>>;
  setConversationListVersion: Dispatch<SetStateAction<number>>;
  setConversationTreeVersion: Dispatch<SetStateAction<number>>;
  setUpsertedConversation: Dispatch<
    SetStateAction<UpsertedConversation | null>
  >;
  setSubAgentSessionEvent: (event: SubAgentSessionEvent) => void;
  /** Record a successful file modification (filesystem-create /
   *  filesystem-replace_edit) against a conversation's stats. The main agent
   *  records with agent: "main"; sub-agents record with agent: "sub" under
   *  their own conversationId so the parent can merge them. */
  recordFileChange: (conversationId: string, record: FileChangeRecord) => void;
  setStreamingConversationIds: Dispatch<SetStateAction<Set<string>>>;
  setCompletedConversationIds: Dispatch<SetStateAction<Set<string>>>;
  setPendingUserQuestionConversationIds: Dispatch<SetStateAction<Set<string>>>;
  setIsLoadingInitialHistory: Dispatch<SetStateAction<boolean>>;
  setDraftToRestore: Dispatch<SetStateAction<string | null>>;
  setRollbackWorkflowComposer: Dispatch<
    SetStateAction<RollbackWorkflowComposerState | null>
  >;
  setRollbackPreview: Dispatch<SetStateAction<RollbackPreview | null>>;
  setRollbackNewChatState: Dispatch<
    SetStateAction<RollbackConversationState | null>
  >;
  setNewChatRequested: Dispatch<SetStateAction<boolean>>;
  setNewChatGeneration: Dispatch<SetStateAction<number>>;
  setSessionViewKey: Dispatch<SetStateAction<string>>;
  setYoloModeState: Dispatch<SetStateAction<boolean>>;
  setIsUpdatingYoloMode: Dispatch<SetStateAction<boolean>>;
  setLiteModeState: Dispatch<SetStateAction<boolean>>;
  setIsUpdatingLiteMode: Dispatch<SetStateAction<boolean>>;
  setGoalModeState: Dispatch<SetStateAction<boolean>>;
  setIsUpdatingGoalMode: Dispatch<SetStateAction<boolean>>;
  setWorktreeModeState: Dispatch<SetStateAction<boolean>>;
  setIsUpdatingWorktreeMode: Dispatch<SetStateAction<boolean>>;
  setWorkflowModeState: Dispatch<SetStateAction<boolean>>;
  setIsUpdatingWorkflowMode: Dispatch<SetStateAction<boolean>>;
  setSwarmModeState: Dispatch<SetStateAction<boolean>>;
  setIsUpdatingSwarmMode: Dispatch<SetStateAction<boolean>>;
  setGoalModeTokenBudgetState: Dispatch<SetStateAction<number>>;
  setPendingToolAuthorizations: Dispatch<SetStateAction<ToolCallInfo[]>>;
  setActivePendingMessages: Dispatch<SetStateAction<string[]>>;
  setCompactionPreview: Dispatch<SetStateAction<string>>;
  setCompactionError: Dispatch<SetStateAction<string | null>>;
  setIsCompacting: Dispatch<SetStateAction<boolean>>;
  setCompactingConversationId: Dispatch<SetStateAction<string | null>>;
  setBackgroundCompactingIds: Dispatch<SetStateAction<string[]>>;

  // Basic session callbacks
  /** opts.preserveViewKey：pending 会话迁移为真实 ID 时保持 sessionViewKey
   *  不变（见 sessionViewKey 字段注释）。 */
  setActiveId: (
    id: string | undefined,
    opts?: { preserveViewKey?: boolean },
  ) => void;
  ensureSession: (key: string, dirId?: string) => void;
  /** 级联中止该会话运行中的 WorkFlow 节点并结算挂起的 workflow-generate。
   *  可选：ctx 组装先于 useConversationManagement，创建后被回填。 */
  abortWorkflowNodes?: (conversationId: string) => void;
  updateSessionMessages: (
    key: string,
    updater: (messages: ChatConversationMessage[]) => ChatConversationMessage[],
  ) => void;
  updateSessionField: <K extends keyof ConversationSessionState>(
    key: string,
    field: K,
    value: ConversationSessionState[K],
  ) => void;
  migrateSession: (oldKey: string, newKey: string) => void;
  addStreamingId: (id: string) => void;
  removeStreamingId: (id: string) => void;

  // Input draft persistence (per-conversation, survives ChatInput unmount)
  saveInputDraft: (conversationId: string | undefined, content: string) => void;
  getInputDraft: (conversationId: string | undefined) => string | undefined;
  clearInputDraft: (conversationId: string | undefined) => void;
  updateRuntimeInputState: (
    conversationId: string | undefined,
    state: ConversationInputRuntimeState,
    nextSelection?: ChatModelSelection,
  ) => void;

  // 通知系统：AI 流程结束 / 敏感命令拦截 / 用户交互确认时触发系统通知
  notifyAiComplete: (options: NotifyAiCompleteOptions) => void;
  notifySensitiveCommandIntercepted: (
    options: NotifySensitiveCommandOptions,
  ) => void;
  notifyUserInteractionRequired: (
    options: NotifyUserInteractionOptions,
  ) => void;
};

/** 待发送队列的显示镜像（按会话隔离；主视图的镜像见 activePendingMessages）。 */
export type PendingQueueMirror = {
  messages: string[];
  modes?: ("queue" | "steer")[];
};

/** 会话的运行时快照（供主视图之外的会话面板读取 ref 态字段）。 */
export type SessionRuntimeSnapshot = {
  worktreeMode: boolean;
  worktreeId: string | null | undefined;
  goalMode: boolean;
  workflowMode: boolean;
  swarmMode: boolean;
  goalModeTokenBudget: number;
  checkpointIds: string[];
  isSending: boolean;
};

/** 会话内存态实时表（每个流式帧都会更换引用）：单独走一个 context 提供。
 *  放进主 context 值会让聊天区整棵树、侧边栏、远控桥等全部消费者随后台
 *  会话的每个流式帧重渲染。 */
export type ChatConversationSessions = Record<string, ConversationSessionState>;

export type UseChatConversationResult = {
  messages: ChatConversationMessage[];
  summary: string;
  conversationVersion: number;
  conversationListVersion: number;
  conversationTreeVersion: number;
  upsertedConversation: UpsertedConversation | null;
  /** pending 槽位 -> 迁移后的真实 conversationId（侧边栏占位替换用）。 */
  pendingToRealConversationIdRef: RefValue<Map<string, string>>;
  /** 当前视图会话 key（真实 id 或新会话槽位 key；随 setActiveId 更新）。
   *  远控通道用它定位“所见 pending 队列”的真实归属（含槽位迁移解析）。 */
  activeSessionKeyRef: RefValue<string | undefined>;
  /** 显式选择/新建会话的请求序号：自动选中据此识别期间是否发生过显式选择。 */
  selectionRequestIdRef: RefValue<number>;
  /** 待发送队列存储（会话 key -> 队列）：远控通道在操作失败时据此输出
   *  现场摘要（诊断用）。 */
  pendingQueueRef: RefValue<Map<string, PendingQueueItem[]>>;
  /** All sub-agent session events keyed by sub-agent conversationId. */
  subAgentSessionEvents: Record<string, SubAgentSessionEvent>;
  /** File changes recorded during this renderer session, keyed by
   *  conversationId. See FileChangeRecord for the shape. */
  fileChangeCoverage: Record<string, FileChangeCoverageRecord[]>;
  recordFileChangeCoverage: (
    conversationId: string,
    record: FileChangeCoverageRecord,
  ) => void;
  mergeFileChangeCoverage: (
    conversationId: string,
    records: FileChangeCoverageRecord[],
  ) => void;
  fileChangeStats: Record<string, FileChangeRecord[]>;
  /** Records a successful file modification for a conversation. */
  recordFileChange: (conversationId: string, record: FileChangeRecord) => void;
  /** 侧边栏消费的会话内存态投影：只在侧边栏实际读取的字段（暂停/运行态、
   *  所属项目，以及 pending 会话用于重建占位记录的首条消息与消息数）变化时
   *  更换引用；消息正文的每个流式帧变化不会影响它，因此整棵侧边栏列表不会
   *  跟着逐帧重渲染。 */
  sessionsForList: Record<string, ConversationSessionState>;
  activeConversationId: string | undefined;
  /** 聊天视图身份 key（chat-area / ChatInput 的 key 用），pending 迁移时保持稳定。 */
  sessionViewKey: string;
  /** Renderer-only generation incremented for every new-chat lifecycle. */
  newChatGeneration: number;
  /** 用户显式点击「新建会话」后为 true；发送首条消息或选中其他会话时复位。 */
  newChatRequested: boolean;
  conversationDirectoryId: string | undefined;
  /** Per-session execution binding; undefined until this session's runtime is ready. */
  conversationWorktreeMode: boolean | undefined;
  conversationWorktreeId: string | null | undefined;
  tokenUsage: TokenUsage | null;
  /** Real-time token probe for the current agent-loop iteration.
   *  Updated on every streaming chunk by the Rust backend; reset to 0
   *  when a new iteration starts. */
  streamTokenCount: number;
  /** Elapsed milliseconds since the streaming request started. */
  streamElapsedMs: number;
  /** Time to first token in milliseconds. */
  streamTtftMs: number;
  /** TTFT captured from the first model iteration in the active run. */
  runTtftMs: number;
  /** First checkpoint in the active conversation. */
  baselineCheckpointId: string | undefined;
  /** Checkpoints in message persistence order. */
  checkpointIds: string[];
  /** Wall-clock timestamp (Date.now()) captured once when an agent loop
   *  starts. Drives the accumulating elapsed timer in StreamMetrics so it
   *  survives conversation switches between parallel streaming sessions. */
  streamStartedAt: number;
  /** Cumulative token usage across every model iteration of the finished run
   *  (fall back to `tokenUsage` for sessions loaded from the DB). */
  runTokenUsage: TokenUsage | null;
  /** Whole-conversation cumulative token usage (every finished run summed). */
  conversationTokenUsage: TokenUsage | null;
  /** Whole-conversation cumulative wall-clock duration (ms). */
  lastRunDurationMs: number;
  /** Whole-conversation cumulative TTFT sum (ms) and request count. */
  conversationTtftSumMs: number;
  conversationRequestCount: number;
  /** External-vision textify progress for the active conversation. Present
   *  while the backend describes user images with the external vision model. */
  visionAnalysis: VisionAnalysisState | undefined;
  /** Scheduled-task trigger info for the active conversation (present when
   *  the conversation was created by a scheduled task firing). */
  triggeredByTask: { name: string; triggeredAt: string } | undefined;
  forkedFromConversationId: string | undefined;
  forkMessageCount: number | undefined;
  streamingConversationIds: Set<string>;
  completedConversationIds: Set<string>;
  attentionRequiredConversationIds: Set<string>;
  isLoadingOlderMessages: boolean;
  hasMoreMessages: boolean;
  /** 每成功写入一页更早历史 +1。 */
  olderPageVersion: number;
  isInitialHistoryLoaded: boolean;
  isLoadingInitialHistory: boolean;
  /** pageSize 缺省在极简模式按视口填充动态估算，其余模式为 CHAT_MESSAGE_PAGE_SIZE；用户消息定位会放大页长减少轮次。
   *  sessionKey 缺省为当前激活会话，会话面板传入自己绑定的会话。 */
  loadOlderMessages: (pageSize?: number, sessionKey?: string) => Promise<void>;
  handleSendMessage: (message: string, options: ChatInputSendOptions) => void;
  pendingMessages: string[];
  pendingMessageModes?: ("queue" | "steer")[];
  /** 撤回一条待发送消息。targetSessionKey 缺省为当前激活会话（桌面面板
   *  只操作激活会话）；远控等跨会话通道可指定“消息所属会话”，从该会话的
   *  队列移除（目标为后台会话时不更新显示镜像，切回时重载）。返回原文；
   *  队列中无此条目时返回 null。 */
  withdrawPendingMessage: (
    index: number,
    targetSessionKey?: string,
  ) => string | null;
  /** 立即发送一条待发送消息（中断目标会话当前运行并直接发出）。
   *  targetSessionKey 语义同上；返回是否命中队列条目。 */
  sendPendingMessageNow: (index: number, targetSessionKey?: string) => boolean;
  /** sessionKey 缺省为当前激活会话；会话面板传入自己绑定的会话。 */
  compactConversation: (
    model?: string,
    apiProfile?: string,
    sessionKey?: string,
  ) => Promise<void>;
  compactionPreview: string;
  compactionError: string | null;
  /** 手动关闭压缩失败提示。 */
  dismissCompactionError: () => void;
  isCompacting: boolean;
  compactingConversationId: string | null;
  backgroundCompactingIds: string[];
  handleSelectConversation: (
    conversationId: string,
    title?: string,
    tokenUsage?: TokenUsage | null,
    directoryId?: string,
  ) => Promise<void>;
  /** directoryId: optional target project for the new conversation (used by
   *  scheduled tasks so the fired conversation lands in the task's bound
   *  project even when the user is viewing another project). */
  handleNewChat: (directoryId?: string) => void;
  refreshConversations: () => void;
  /** 仅刷新侧边栏树形数据（workflow 节点 / 子代理会话）：节点会话创建与
   *  状态变化时使用，不重拉主会话列表。 */
  refreshConversationTree: () => void;
  /** 释放指定会话的本地缓存（运行中与激活中的会话不释放），下次选中时从数据库重新加载。 */
  releaseConversationSessions: (conversationIds: string[]) => void;
  /** 同步更新内存中某会话的 summary（如重命名会话后让 TopBar 标题即时刷新）。 */
  updateConversationSummary: (conversationId: string, summary: string) => void;
  /** 按会话 key 更新内存中的消息列表：工具卡片本地收口（见 BashToolCall）
   *  等渲染层组件据此回写自己所在会话的消息状态。 */
  updateSessionMessages: ConversationContextValue["updateSessionMessages"];
  updateRuntimeInputState: ConversationContextValue["updateRuntimeInputState"];
  /** 读取会话的内存态输入选择：输入区 hydration 时优先于数据库快照。 */
  getRuntimeInputState: (
    conversationId: string,
  ) => ConversationInputRuntimeState | undefined;
  isStreaming: boolean;
  isAborting: boolean;
  isPaused: boolean;
  handleAbort: () => void;
  /** sessionKey 缺省为当前激活会话；会话面板传入自己绑定的会话。 */
  handlePause: (sessionKey?: string) => void;
  handleResume: (sessionKey?: string) => void;
  abortConversation: (conversationId: string) => void;
  /** 级联中止该会话运行中的 WorkFlow 节点并结算挂起的 workflow-generate。 */
  abortWorkflowNodes: (conversationId: string) => void;
  handleForkConversation: (
    conversationId: string,
    upToResponseId: string,
  ) => Promise<void>;
  draftToRestore: string | null;
  clearDraftToRestore: () => void;
  rollbackWorkflowComposer: RollbackWorkflowComposerState | null;
  clearRollbackWorkflowComposer: () => void;
  /** 保存/读取/清除某会话的输入草稿（含图片 chip）。详见
   *  ConversationContextValue.inputDraftsRef 的注释。 */
  saveInputDraft: (conversationId: string | undefined, content: string) => void;
  getInputDraft: (conversationId: string | undefined) => string | undefined;
  clearInputDraft: (conversationId: string | undefined) => void;
  /** Opens a new conversation in the current view and auto-sends `content`
   *  (memo / plugin "let AI build it" entries). Requests are delivered one at
   *  a time (FIFO): the next one opens its new-chat view only after the
   *  previous request was sent. */
  buildFromContent: (content: string) => void;
  /** Starts a new conversation in the background WITHOUT switching the
   *  current view (scheduled tasks). directoryId: target project ("" or
   *  omitted = the currently active project). options: one-shot overrides —
   *  the conversation uses the configured API profile / advanced model /
   *  thinking strength, while basicModel applies only to its first title.
   *  taskName: shown on the conversation's "triggered by scheduled task"
   *  banner. Resolves once the first message has been dispatched. */
  startBackgroundConversation: (
    content: string,
    directoryId?: string,
    options?: ScheduledTaskRunOptions,
    taskName?: string,
  ) => Promise<void>;
  /** 后台 run 并等待其结束；conversationId 给定时续写该会话。 */
  runBackgroundConversation: (
    content: string,
    directoryId?: string,
    options?: ScheduledTaskRunOptions,
    taskName?: string,
    conversationId?: string,
  ) => Promise<BackgroundRunResult>;
  /** Head of the auto-send queue awaiting delivery by the ChatInput. */
  autoSendRequest: AutoSendRequest | null;
  /** Claims the head request for sending; false when it was already claimed
   *  (ChatInput rebuilt / several inputs mounted) or is no longer the head. */
  claimAutoSend: (id: number) => boolean;
  /** Marks the head request as sent and activates the next queued one. */
  completeAutoSend: (id: number) => void;
  /** 回填输入框但不自动发送；newChat 时先新建会话（可指定目标项目）。 */
  prefillComposer: (
    content: string,
    options?: { newChat?: boolean; directoryId?: string },
  ) => void;
  /** 回滚入口：sessionKey 缺省为当前激活会话，会话面板传入自己绑定的会话。 */
  handleRollback: (messageId: string, sessionKey?: string) => void;
  /** 回滚变更计算中（弹窗弹出前）的消息 id，入口按钮据此显示 loading。 */
  rollbackPreparingMessageId: string | null;
  rollbackPreview: RollbackPreview | null;
  rollbackNewChatState: RollbackConversationState | null;
  /** deleteMemories=true 时把被回滚轮次保存的项目记忆一并删除；默认保留。 */
  confirmRollback: (
    mode: RollbackMode,
    deleteMemories?: boolean,
  ) => Promise<void>;
  cancelRollback: () => void;
  yoloMode: boolean;
  isUpdatingYoloMode: boolean;
  setYoloMode: (enabled: boolean) => Promise<void>;
  refreshYoloMode: () => Promise<boolean>;
  liteMode: boolean;
  isUpdatingLiteMode: boolean;
  setLiteMode: (enabled: boolean) => Promise<void>;
  refreshLiteMode: () => Promise<boolean>;
  /** Goal/WorkTree/WorkFlow 模式与预算：sessionKey 缺省为当前激活会话，
   *  会话面板传入自己绑定的会话（此时不更新主视图的显示态）。 */
  goalMode: boolean;
  isUpdatingGoalMode: boolean;
  setGoalMode: (enabled: boolean, sessionKey?: string) => Promise<void>;
  refreshGoalMode: (sessionKey?: string) => Promise<boolean>;
  worktreeMode: boolean;
  isUpdatingWorktreeMode: boolean;
  pendingWorktreeId: string | null;
  setPendingWorktreeId: (worktreeId: string | null) => void;
  /** WorkTree 模式已开启但未绑定工作树时的内置提示文案（非空即弹出）。 */
  worktreeModeNotice: string | null;
  setWorktreeModeNotice: (message: string | null) => void;
  setWorktreeMode: (enabled: boolean, sessionKey?: string) => Promise<void>;
  refreshWorktreeMode: (sessionKey?: string) => Promise<boolean>;
  workflowMode: boolean;
  isUpdatingWorkflowMode: boolean;
  setWorkflowMode: (enabled: boolean, sessionKey?: string) => Promise<void>;
  refreshWorkflowMode: (sessionKey?: string) => Promise<boolean>;
  swarmMode: boolean;
  isUpdatingSwarmMode: boolean;
  setSwarmMode: (enabled: boolean, sessionKey?: string) => Promise<void>;
  refreshSwarmMode: (sessionKey?: string) => Promise<boolean>;
  goalModeTokenBudget: number;
  setGoalModeTokenBudget: (
    budget: number,
    sessionKey?: string,
  ) => Promise<void>;
  refreshGoalModeTokenBudget: (sessionKey?: string) => Promise<void>;
  pendingToolAuthorizations: ToolCallInfo[];
  /** 授权结算按授权项自身的会话归属生效；无需调用方指定会话。 */
  approveToolAuthorization: (toolCall: ToolCallInfo) => void;
  approveToolAuthorizationAlways: (toolCall: ToolCallInfo) => void;
  rejectToolAuthorization: (toolCall: ToolCallInfo, reason: string) => void;
  answerUserQuestion: (
    questionId: string,
    selectedOptions: string[],
    customAnswers: string[],
  ) => void;
  cancelUserQuestion: (questionId: string) => void;
  /** 撤销已提交的回答/拒答：仅当该题的结算仍在暂存（同批还有其他提问未作答、
   *  agent loop 未续上）时生效，撤销后卡片回到待作答并保留原答案草稿。 */
  revertUserQuestion: (questionId: string) => void;
  /** 读取/保存/清除提问卡片未提交的交互草稿（按 questionId）。卡片因会话
   *  切换等重挂载时据此恢复已勾选的选项与自定义回答。 */
  getUserQuestionDraft: (questionId: string) => UserQuestionDraft | undefined;
  saveUserQuestionDraft: (questionId: string, draft: UserQuestionDraft) => void;
  clearUserQuestionDraft: (questionId: string) => void;
  /**
   * ===== 会话面板（右侧面板内的独立会话视图）=====
   * 以下 API 让「主视图之外的第二个聊天表面」复用同一个运行时：不切换主视图
   * 即可为某个会话加载历史、查看其待发送队列与待授权工具，并保留其缓存。
   */
  /** 为指定会话加载初始历史（不切换主视图）；已加载时直接返回。 */
  loadConversationScope: (
    conversationId: string,
    directoryId?: string,
  ) => Promise<void>;
  /** 钉住 / 解除钉住会话的内存缓存：钉住期间跳过缓存 TTL 回收。 */
  pinSessionScope: (conversationId: string, pinned: boolean) => void;
  /** 各会话的待授权工具列表（按会话隔离；主视图读 pendingToolAuthorizations）。 */
  pendingToolAuthorizationsBySession: Record<string, ToolCallInfo[]>;
  /** 各会话的待发送队列显示镜像（会话面板据此渲染队列）。 */
  pendingQueueMirrors: Record<string, PendingQueueMirror>;
  /** 读取指定会话的运行时快照（ref 镜像，供会话面板展示）。 */
  readSessionRuntime: (conversationId: string) => SessionRuntimeSnapshot;
  /** 当前运行时是否位于独立面板窗口（独立窗口隐藏不可用的入口卡片等）。 */
  isDetachedWindow: boolean;
};

// Re-export preload types for convenience
export type {
  ApiConfigRecord,
  ChatConversationRecord,
  ChatMessageRecord,
  CheckpointFileChange,
  TokenUsage,
  UserQuestionRequest,
};

export const PENDING_SESSION_KEY = "__pending__";
/**
 * 新会话（尚未获得真实 conversationId）的会话 key 前缀。每个显式新建的
 * 会话视图分配一个独立序号槽位（__pending__:N）：上一个新会话的流式 run
 * 仍占用自己的槽位时，新会话的发送立即获得空闲槽位并行运行，互不阻塞。
 */
export const PENDING_SESSION_KEY_PREFIX = "__pending__:";
export const getPendingSessionKey = (seq: number): string =>
  `${PENDING_SESSION_KEY_PREFIX}${seq}`;
/** 后台新建会话（定时任务）的 pending 槽位 key：与新会话视图的序号槽位
 *  分属不同命名空间，永远不会成为当前视图会话，迁移时也就不会切换视图。 */
export const getBackgroundPendingSessionKey = (seq: number): string =>
  `${PENDING_SESSION_KEY_PREFIX}bg-${seq}`;
/** 判断 key 是否属于"新会话"（未迁移到真实 conversationId 的会话）。 */
export const isPendingSessionKey = (key: string | undefined | null): boolean =>
  !!key &&
  (key === PENDING_SESSION_KEY || key.startsWith(PENDING_SESSION_KEY_PREFIX));
export const CHAT_MESSAGE_PAGE_SIZE = 10;

export const toMessageRecordRefs = (
  records: ChatMessageRecord[],
): MessageRecordRef[] => records.map(({ id, role }) => ({ id, role }));

/**
 * 向前翻页游标：跳过窗口头部的孤立 tool 记录（其所属助手消息在更早一页），
 * 让它们随上一页一并取回，结果才能挂到对应的工具调用上。
 */
export const olderPageCursorOf = (
  records: MessageRecordRef[],
): string | undefined =>
  (records.find((record) => record.role !== "tool") ?? records[0])?.id;
