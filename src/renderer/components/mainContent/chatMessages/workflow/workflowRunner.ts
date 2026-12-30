// WorkFlow 运行时：阻塞式工具挂起/结算注册表 + 节点执行引擎。
// 节点执行与子代理同构：每个节点创建一个真实主会话（createWorkflowNodeSession），
// 在 ctx 上注册内存会话并走增量消息 agent loop（流式渲染/工具授权/中止检查），
// 节点完成后提取 handoff 交接给下一个节点的新会话。

import type {
  ChatConversationMessage,
  ConversationContextValue,
  ToolAuthorizationDecision,
  ToolCallInfo,
} from "../utils/conversationTypes";
import type { ChatInputSendOptions } from "../../chatInput/types";
import type { MessageOrigin } from "../../../../../preload/types/api";
import {
  demotePendingSteering,
  hasPendingSteering,
  refreshPendingMessages,
  takeNextQueuedMessage,
  takePendingSteering,
} from "../utils/pendingInputs";
import {
  getResponsesFastModeFromConfig,
  resolveEffectiveThinkingValue,
} from "../../chatInput/configThinking";
import { rejectionKeepsAiFlow } from "../utils/conversationTypes";
import {
  createMessageId,
  deleteCheckpoints,
  directoryIdToPath,
  formatMessageTime,
  formatToolResultsContent,
  getErrorMessage,
  inheritConversationWorktreeBinding,
  parseToolCalls,
  resolveConversationWorkspacePath,
  updateFirstMatchingToolCall,
} from "../utils/conversationHelpers";
import { resolveResponseDisposition } from "../utils/responseDisposition";
import {
  buildCompactionResumeMessages,
  runAutoCompactionGate,
} from "../utils/autoCompaction";
import { settleResponseHtmlPreviewEligibility } from "../utils/messageSettlement";
import {
  failedModelMessage,
  modelFailureReason,
  settleApiCancellation,
} from "../hooks/modelResponseFailure";
import { injectSessionIdIntoToolArgs } from "../utils/toolSessionMetadata";
import {
  accumulateRunTokenUsage,
  bindPersistedAssistantRecordId,
  createAwaitHookDecision,
  createStreamChunkHandler,
  createStreamIdHandler,
  remapPersistedUserMessageIds,
  resetIterationStreamMetrics,
  resetRunStreamMetrics,
  persistConversationModelSelection,
} from "../hooks/agentLoopHelpers";
import {
  applyUserMessageHookOutcome,
  runSessionStartHookGate,
  runStopHookGate,
  runToolHookGate,
  runUserMessageHookGate,
  type HookGateDeps,
} from "../hooks/agentHookGates";
import { buildHookDeniedResult } from "../hooks/hookOutcome";
import { parseToolPhase } from "../hooks/toolWatchdog";
import { SUB_AGENT_MAIN_TOOL_NAMES } from "../hooks/subAgentActivation";
import { appendToolCorrectionNote } from "../hooks/toolCorrection";
import {
  applyToolCorrectionToCall,
  correctFailedToolCall,
  createToolDefinitionLookup,
} from "../hooks/toolCorrectionRunner";
import {
  beginSubAgentParentTask,
  closeSubAgentParentIfIdle,
  reportSubAgentParentError,
} from "../hooks/subAgentParentInbox";
import {
  finishAgentTask,
  startAgentTask,
  type AgentTaskHistory,
} from "../hooks/taskHistory";
import type { SubAgentExecutionMode } from "../../../../../shared/subAgentRuns";

export type WorkflowNodeData = {
  id: string;
  name: string;
  label: string;
  prompt: string;
  description: string;
  apiProfile: string;
  model: string;
};

type WorkflowUserMessage = {
  role: "user";
  content: string;
  origin: MessageOrigin;
};

export type WorkflowEdgeItem = { source: string; target: string };

export type WorkflowGraph = {
  title: string;
  nodes: WorkflowNodeData[];
  edges: WorkflowEdgeItem[];
};

export type WorkflowNodeItem = WorkflowNodeData & {
  runStatus: NodeRunStatus;
  errorMessage: string;
  conversationId: string;
  handoffContent: string;
};

export type NodeRunStatus = "pending" | "running" | "completed" | "failed";

export type WorkflowRunnerStatus = "idle" | "running" | "completed" | "failed";

export const WORKFLOW_RUNNER_EVENT = "workflow-runner:progress";
export const WORKFLOW_READY_EVENT = "workflow-runner:ready";

type RunnerEventDetail = {
  parentConversationId: string;
  /** 触发执行的 workflow-generate 工具调用 id：同一会话多个 flow 卡片
   *  的事件隔离键（节点 id 在不同 flow 间可能重名，不能只按会话过滤）。 */
  interactionId: string;
  /** run 来源："run" = generate 卡片执行；"resume" = workflow-resume 续跑。
   *  同 flow 的多张卡片据此做画布宿主切换（非本次 run 的卡片收起画布）。 */
  origin?: "run" | "resume";
  /** 发起本次 run 的工具调用 id（run = generate 卡片 id；resume = 续跑
   *  卡片 id）：卡片判断「事件是否属于自己」的依据。 */
  originInteractionId?: string;
  status: WorkflowRunnerStatus;
  nodeId?: string;
  /** 节点自身状态：与整体 status 解耦——节点完成时整体仍在 running，
   *  观测中的卡片靠它即时把节点 icon 从 loading 切到完成/失败。 */
  nodeStatus?: NodeRunStatus;
  conversationId?: string;
  error?: string;
};

type ReadyEventDetail = {
  parentConversationId: string;
  interactionId: string;
};

type PendingWorkflow = {
  interactionId: string;
  parentConversationId: string;
  directoryId: string;
  graph: WorkflowGraph;
  resolve: (result: string) => void;
  settled: boolean;
};

const pendingWorkflows = new Map<string, PendingWorkflow>();

// ---------------------------------------------------------------------------
// 事件广播
// ---------------------------------------------------------------------------

export function emitWorkflowReady(detail: ReadyEventDetail): void {
  window.dispatchEvent(
    new CustomEvent<ReadyEventDetail>(WORKFLOW_READY_EVENT, { detail }),
  );
}

export function subscribeWorkflowReady(
  handler: (detail: ReadyEventDetail) => void,
): () => void {
  const listener = (event: Event): void => {
    handler((event as CustomEvent<ReadyEventDetail>).detail);
  };
  window.addEventListener(WORKFLOW_READY_EVENT, listener);
  return () => window.removeEventListener(WORKFLOW_READY_EVENT, listener);
}

function emitProgress(detail: RunnerEventDetail): void {
  window.dispatchEvent(
    new CustomEvent<RunnerEventDetail>(WORKFLOW_RUNNER_EVENT, { detail }),
  );
}

export function subscribeWorkflowRunner(
  parentConversationId: string,
  interactionId: string,
  handler: (detail: RunnerEventDetail) => void,
): () => void {
  const listener = (event: Event): void => {
    const detail = (event as CustomEvent<RunnerEventDetail>).detail;
    if (
      detail.parentConversationId !== parentConversationId ||
      detail.interactionId !== interactionId
    ) {
      return;
    }
    handler(detail);
  };
  window.addEventListener(WORKFLOW_RUNNER_EVENT, listener);
  return () => window.removeEventListener(WORKFLOW_RUNNER_EVENT, listener);
}

// ---------------------------------------------------------------------------
// 阻塞式工具入口（与 sub-agents-activate 同语义：工具调用挂起直到用户确认）
// ---------------------------------------------------------------------------

export function parseWorkflowGraph(argsJson: string): WorkflowGraph {
  try {
    const parsed = JSON.parse(argsJson) as {
      title?: string;
      nodes?: Partial<WorkflowNodeData>[];
      edges?: { source?: string; target?: string }[];
    };
    const nodes: WorkflowNodeData[] = (parsed.nodes ?? []).map((node) => ({
      id: node.id ?? "",
      name: node.name ?? "",
      label: node.label ?? node.name ?? "",
      prompt: node.prompt ?? "",
      description: node.description ?? "",
      apiProfile: node.apiProfile ?? "",
      model: node.model ?? "",
    }));
    const edges: WorkflowEdgeItem[] = (parsed.edges ?? []).map((edge) => ({
      source: edge.source ?? "",
      target: edge.target ?? "",
    }));
    return { title: parsed.title ?? "", nodes, edges };
  } catch {
    return { title: "", nodes: [], edges: [] };
  }
}

/** 持久化画布 payload 中的节点：只含配置字段与位置。运行态字段
 *  （runStatus/errorMessage/conversationId/handoffContent）绝不落盘，
 *  由卡片从 DB 恢复；字段缺省表示 payload 未提供（损坏数据）。
 *  桌面卡片与远控桥（移动端执行 / 展示）共用同一解析。 */
export type PersistedCanvasNode = {
  id: string;
  name?: string;
  label?: string;
  prompt?: string;
  description?: string;
  apiProfile?: string;
  model?: string;
  position?: { x: number; y: number };
};

export type PersistedCanvasPayload = {
  version: number;
  nodes: PersistedCanvasNode[];
  edges: { source: string; target: string }[];
};

/** 防御性解析 DB 画布 payload：JSON 损坏/结构不符都静默返回 null，
 *  让调用方回退到 args 解析图，绝不能因坏数据崩溃。 */
export function parseWorkflowCanvasPayload(
  raw: string,
): PersistedCanvasPayload | null {
  try {
    const parsed = JSON.parse(raw) as PersistedCanvasPayload | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !Array.isArray(parsed.nodes) ||
      !Array.isArray(parsed.edges)
    ) {
      return null;
    }
    const nodes = parsed.nodes
      .filter(
        (node): node is PersistedCanvasNode =>
          Boolean(node) && typeof node.id === "string" && node.id.length > 0,
      )
      .map((node) => ({
        id: node.id,
        name: typeof node.name === "string" ? node.name : undefined,
        label: typeof node.label === "string" ? node.label : undefined,
        prompt: typeof node.prompt === "string" ? node.prompt : undefined,
        description:
          typeof node.description === "string" ? node.description : undefined,
        apiProfile:
          typeof node.apiProfile === "string" ? node.apiProfile : undefined,
        model: typeof node.model === "string" ? node.model : undefined,
        position:
          node.position &&
          typeof node.position.x === "number" &&
          Number.isFinite(node.position.x) &&
          typeof node.position.y === "number" &&
          Number.isFinite(node.position.y)
            ? { x: node.position.x, y: node.position.y }
            : undefined,
      }));
    const edges = parsed.edges
      .filter(
        (edge): edge is { source: string; target: string } =>
          Boolean(edge) &&
          typeof edge.source === "string" &&
          edge.source.length > 0 &&
          typeof edge.target === "string" &&
          edge.target.length > 0,
      )
      .map((edge) => ({ source: edge.source, target: edge.target }));
    return { version: parsed.version, nodes, edges };
  } catch {
    // JSON 损坏：静默回退，调用方保持 args 解析基线。
    return null;
  }
}

/**
 * 阻塞式执行 workflow-generate：注册结算句柄并挂起，直到用户
 * - 确认执行（结算为节点执行汇总），或
 * - 不满意而输入回复（结算为用户文本，模型据此重新设计）。
 */
export function executeWorkflowGenerate(
  argsJson: string,
  parentConversationId: string,
  directoryId: string,
  interactionId: string,
): Promise<string> {
  const graph = parseWorkflowGraph(argsJson);
  if (graph.nodes.length === 0) {
    return Promise.resolve(
      JSON.stringify({
        success: false,
        error:
          "workflow-generate received no nodes; re-design the graph and try again",
      }),
    );
  }
  pendingWorkflows.delete(interactionId);
  const entry: PendingWorkflow = {
    interactionId,
    parentConversationId,
    directoryId,
    graph,
    resolve: () => {},
    settled: false,
  };
  const promise = new Promise<string>((resolve) => {
    entry.resolve = (result: string): void => {
      if (entry.settled) {
        return;
      }
      entry.settled = true;
      resolve(result);
      pendingWorkflows.delete(interactionId);
    };
  });
  pendingWorkflows.set(interactionId, entry);
  emitWorkflowReady({
    parentConversationId,
    interactionId,
  });
  return promise;
}

/**
 * 结算一个挂起的 workflow-generate 工具调用（幂等：重复调用被忽略）。
 * `result` 是回传给模型 JSON 字符串。
 */
export function settleWorkflow(interactionId: string, result: string): boolean {
  const entry = pendingWorkflows.get(interactionId);
  if (!entry || entry.settled) {
    return false;
  }
  entry.resolve(result);
  return true;
}

export function getPendingWorkflow(
  interactionId: string,
): PendingWorkflow | undefined {
  return pendingWorkflows.get(interactionId);
}

/** workflow-generate 工具调用是否挂起中（供 UI 判断）。 */
export function isWorkflowPending(interactionId: string): boolean {
  return pendingWorkflows.has(interactionId);
}

/** 会话中止时清理挂起的工作流（避免僵尸 promise）。 */
export function abandonWorkflow(interactionId: string): void {
  const entry = pendingWorkflows.get(interactionId);
  if (entry && !entry.settled) {
    entry.resolve(
      JSON.stringify({
        success: false,
        error: "Workflow was aborted by the user",
      }),
    );
  }
}

// ---------------------------------------------------------------------------
// 执行引擎（子代理同构：节点 = 主会话，ctx 驱动增量消息循环）
// ---------------------------------------------------------------------------

/** 节点内禁止的交互式工具：节点后台串行执行，无法也不应请求用户交互。
 *  子代理（sub-agents-）除外：节点是真实主会话，允许派生子代理，
 *  其交互在子代理会话内处理，侧边栏以 节点 → 子代理 树形展示。 */
const INTERACTIVE_TOOL_PREFIXES = ["user-interaction-", "workflow-"];

type RunnerOptions = {
  parentConversationId: string;
  /** 触发执行的 workflow-generate 工具调用 id：多 flow 卡片隔离键。 */
  interactionId: string;
  directoryId: string;
  /** 父会话自身使用的 API 配置/模型/思考强度：节点未单独选择时的兜底
   *  （会话可独立改配置与思考强度，因此跟随会话而非全局 active 配置；
   *  均空则回落全局默认）。 */
  sessionApiProfile?: string;
  sessionModel?: string;
  sessionThinkingStrength?: string | null;
  nodes: WorkflowNodeItem[];
  edges: WorkflowEdgeItem[];
  /** 每个节点会话创建后回调（侧边栏节点树刷新）。 */
  onNodeConversationCreated?: (conversationId: string) => void;
};

export type WorkflowRunOutcome = {
  success: boolean;
  summary: {
    nodeId: string;
    label: string;
    status: string;
    conversationId: string;
    handoff: string;
    tokens: number;
  }[];
  totalTokens?: number;
  error?: string;
  /** 失败节点详情：主流程据此向用户说明失败点，并决定是否续跑。 */
  failedNode?: {
    /** flow 标识 = workflow-generate 工具调用 id，续跑工具的入参。 */
    flowId: string;
    nodeId: string;
    label: string;
    conversationId: string;
    error: string;
  };
  /** 失败节点是否可通过 workflow-resume 续跑（失败上下文仍在内存）。 */
  resumable?: boolean;
};

/**
 * run 结果 → 工具调用结算载荷（回传给模型的 JSON 字符串）：成功时附节点
 * 汇总与 token，失败时附失败节点详情与续跑指引（模型据此向用户说明失败点
 * 并询问是否续跑）。桌面卡片与远控桥（移动端执行）共用，保证同一会话内
 * 两处触发的执行对模型呈现完全一致。
 */
export function buildWorkflowSettlePayload(
  outcome: WorkflowRunOutcome,
): string {
  return JSON.stringify({
    success: outcome.success,
    summary: outcome.summary,
    ...(outcome.totalTokens ? { totalTokens: outcome.totalTokens } : {}),
    ...(outcome.error ? { error: outcome.error } : {}),
    // 失败节点详情 + 续跑指引：主流程据此向用户说明失败点，询问
    // 是否续跑；同意后调用 workflow-resume（flowId + 可选继续提示词）。
    ...(outcome.failedNode
      ? {
          failedNode: outcome.failedNode,
          resumable: outcome.resumable,
          resumeInstruction:
            "The workflow PAUSED on this failed node; later nodes did not run. Tell the user which node failed and why, then ask whether to resume it. If the user agrees, call the workflow-resume tool with flowId from failedNode and an optional continuePrompt (a short instruction for the failed node's agent on how to continue, e.g. the user's fix suggestion). If the user declines, stop and summarize what was completed.",
        }
      : {}),
  });
}

/** 失败 flow 的续跑上下文：run 失败时登记，workflow-resume 据此原会话续跑。 */
type FailedFlowEntry = {
  directoryId: string;
  sessionApiProfile: string;
  sessionModel: string;
  sessionThinkingStrength: string | null;
  nodes: WorkflowNodeItem[];
  edges: WorkflowEdgeItem[];
  onNodeConversationCreated?: (conversationId: string) => void;
  /** flow 级文件检查点：续跑复用原 checkpoint，保证回滚语义完整。 */
  flowCheckpointId: string;
  failedNodeId: string;
  failedConversationId: string;
};

// 失败 flow 注册表：key = `父会话:interactionId`（与 runnerRegistry 同键）。
// 节点失败即写入，续跑成功或 flow 完成时清除；内存生命周期与 runner 一致
// （应用重启后模型侧无续跑上下文，走卡片"继续执行"的断点重跑路径）。
const failedFlows = new Map<string, FailedFlowEntry>();

/** workflow 执行器：由 useAgentLoop 在主会话工具调用时创建并注册。 */
export type WorkflowRunExecutor = {
  runWorkflow: (options: RunnerOptions) => Promise<WorkflowRunOutcome>;
  /** 从失败节点原会话续跑：发送继续提示词，完成后继续后续节点。 */
  resumeWorkflow: (params: {
    parentConversationId: string;
    interactionId: string;
    /** 触发续跑的 workflow-resume 工具调用 id（画布宿主切换依据）。 */
    originInteractionId: string;
    continuePrompt?: string;
  }) => Promise<WorkflowRunOutcome>;
};

/** runner 事件与进度持久化的参数形态（runWorkflow / resumeWorkflow 共用）。 */
type FlowEmitDetail = {
  status: WorkflowRunnerStatus;
  nodeId?: string;
  nodeStatus?: NodeRunStatus;
  conversationId?: string;
  error?: string;
};
type FlowEmit = (detail: FlowEmitDetail) => void;
type FlowPersistRun = (
  runStatus: "running" | "completed" | "failed",
  currentIndex: number,
  lastHandoff: string,
  tokens: number,
  flowCheckpointId: string,
  errorMessage?: string,
) => void;

type WorkflowRunnerDeps = {
  ctx: ConversationContextValue;
  requestToolAuthorizations: (
    toolCalls: ToolCallInfo[],
    conversationId: string,
    projectId?: string,
  ) => Promise<ToolAuthorizationDecision[]>;
  /** 子代理激活执行器（渲染进程异步运行时）：节点内允许派生子代理，
   *  子代理在节点会话下运行，交互与授权在子代理会话内处理。
   *  节点只允许同步子代理：默认执行方式固定传 sync。 */
  executeSubAgentActivation: (
    argsJson: string,
    parentConversationId: string,
    dirId: string,
    toolCallInteractionId: string | undefined,
    checkpointIds: string[],
    defaultExecutionMode: SubAgentExecutionMode,
  ) => Promise<string>;
  /** 主会话子代理管理工具（getResult/continue/cancel）执行器 */
  executeSubAgentMainTool: (
    toolName: string,
    argsJson: string,
    parentConversationId: string,
    checkpointIds: string[],
    defaultExecutionMode: SubAgentExecutionMode,
  ) => Promise<string>;
};

// runner 注册表：key = `父会话:interactionId`。useAgentLoop 处理
// workflow-generate 工具调用时注册（闭包持有新鲜的 ctx），对应的
// WorkflowToolCall 卡片执行时按自己的 interactionId 取用。主 loop 的
// await 保证注册方闭包始终存活。
const runnerRegistry = new Map<string, WorkflowRunExecutor>();

const runnerRegistryKey = (
  parentConversationId: string,
  interactionId: string,
): string => `${parentConversationId}:${interactionId}`;

export function registerWorkflowRunner(
  parentConversationId: string,
  interactionId: string,
  executor: WorkflowRunExecutor,
): void {
  runnerRegistry.set(
    runnerRegistryKey(parentConversationId, interactionId),
    executor,
  );
}

export function getWorkflowRunner(
  parentConversationId: string,
  interactionId: string,
): WorkflowRunExecutor | undefined {
  return runnerRegistry.get(
    runnerRegistryKey(parentConversationId, interactionId),
  );
}

// 活跃 run 注册表：key = `父会话:interactionId`。runWorkflow/resumeWorkflow
// 开始时登记、结束时移除。UI 重挂载恢复状态时据此区分"真在运行"（保留
// running + 持续接事件）与"重启后残留的 running 记录"（降级为 pending）；
// value 记录 run 来源，卡片据此判断画布宿主（自己的 run 展开画布，
// 他人接管的 run 收起画布）。
type ActiveWorkflowRun = {
  origin: "run" | "resume";
  /** 发起本次 run 的工具调用 id（卡片归属判断依据）。 */
  originInteractionId: string;
};
const activeRuns = new Map<string, ActiveWorkflowRun>();

export function isWorkflowRunActive(
  parentConversationId: string,
  interactionId: string,
): boolean {
  return activeRuns.has(runnerRegistryKey(parentConversationId, interactionId));
}

/** 活跃 run 的来源信息：无活跃 run 时返回 undefined。 */
export function getActiveWorkflowRun(
  parentConversationId: string,
  interactionId: string,
): ActiveWorkflowRun | undefined {
  return activeRuns.get(runnerRegistryKey(parentConversationId, interactionId));
}

// 活跃 run 的实时节点状态：事件瞬发，挂载中的卡片可能错过（画布异步
// 恢复完成前，事件更新作用于空节点数组），而 DB 写入又滞后于 runner
// 内存状态。卡片挂载恢复完成后据此对齐最新节点状态，避免"节点实际已
// 在续跑、卡片仍显示上次失败"的冻结画面。
const activeRunNodeStates = new Map<string, Map<string, NodeRunStatus>>();

/** 读取活跃 run 的实时节点状态（无活跃 run 时 undefined）。 */
export function getActiveRunNodeStates(
  parentConversationId: string,
  interactionId: string,
): Map<string, NodeRunStatus> | undefined {
  return activeRunNodeStates.get(
    runnerRegistryKey(parentConversationId, interactionId),
  );
}

/** 记录活跃 run 中节点的最新状态（runFlowNodes 各状态变化点调用）。 */
const setActiveNodeRunState = (
  flowKey: string,
  nodeId: string,
  status: NodeRunStatus,
): void => {
  let nodeStates = activeRunNodeStates.get(flowKey);
  if (!nodeStates) {
    nodeStates = new Map();
    activeRunNodeStates.set(flowKey, nodeStates);
  }
  nodeStates.set(nodeId, status);
};

// 活跃节点会话注册表：key = 父会话 id，value = 该父会话正在执行的节点
// 会话 id 集合。主会话中断/删除时据此级联停止所有节点。
const activeNodeSessions = new Map<string, Set<string>>();

/** 父会话当前正在执行的节点会话 id 列表（副本，供级联中止遍历）。 */
export function getActiveWorkflowNodeIds(
  parentConversationId: string,
): string[] {
  return Array.from(activeNodeSessions.get(parentConversationId) ?? []);
}

/** 会话是否为正在执行的 WorkFlow 节点会话。sendPendingMessageNow 据此把
 *  "立即发送"路由到节点的 force-send 路径（与子代理分支同语义）。 */
export function isActiveWorkflowNodeSession(conversationId: string): boolean {
  for (const nodeIds of activeNodeSessions.values()) {
    if (nodeIds.has(conversationId)) {
      return true;
    }
  }
  return false;
}

/** 会话中断时结算其所有挂起的 workflow-generate（避免僵尸 promise）。 */
export function abandonWorkflowsForConversation(
  parentConversationId: string,
): void {
  for (const [interactionId, entry] of pendingWorkflows) {
    if (entry.parentConversationId === parentConversationId && !entry.settled) {
      abandonWorkflow(interactionId);
    }
  }
}

/**
 * 计算执行顺序：委托 Rust 端 validateWorkflowGraph（与 workflow-generate
 * MCP 工具共用同一 Kahn 拓扑排序 + 环检测实现），前端不再重复实现拓扑
 * 逻辑。校验失败或桥不可用时回退为输入顺序且 validated=false（与原
 * topologicalOrder 的环退化行为一致），runFlowNodes 据此走降级补跑。
 */
async function resolveExecutionOrder(
  nodes: WorkflowNodeItem[],
  edges: WorkflowEdgeItem[],
): Promise<{ order: string[]; validated: boolean }> {
  try {
    const nodesPayload = nodes.map((node) => ({
      id: node.id,
      name: node.name,
      label: node.label,
      prompt: node.prompt,
      description: node.description,
      apiProfile: node.apiProfile,
      model: node.model,
    }));
    const edgesPayload = edges.map((edge) => ({
      source: edge.source,
      target: edge.target,
    }));
    const result = await window.snow.validateWorkflowGraph(
      JSON.stringify(nodesPayload),
      JSON.stringify(edgesPayload),
    );
    if (result.errors.length === 0 && result.order.length === nodes.length) {
      return { order: result.order, validated: true };
    }
  } catch {
    // 桥不可用：回退输入顺序，执行不阻塞
  }
  return { order: nodes.map((node) => node.id), validated: false };
}

/** 节点合并 handoff 输入：label 用于多前驱分节标题。 */
type NodeHandoffInput = { label: string; content: string };

/**
 * 由 edges 计算直接前驱/后继（对齐 Rust validate_graph 的入度语义：
 * 跳过 dangling 与 self-loop 边，重复边去重）；数组按 orderIndex 排序，
 * 多前驱 handoff 分节顺序因此确定。
 */
function buildGraphAdjacency(
  nodes: WorkflowNodeItem[],
  edges: WorkflowEdgeItem[],
  orderIndex: Map<string, number>,
): { preds: Map<string, string[]>; succs: Map<string, string[]> } {
  const nodeIds = new Set(nodes.map((node) => node.id));
  const predSets = new Map<string, Set<string>>();
  const succSets = new Map<string, Set<string>>();
  for (const node of nodes) {
    predSets.set(node.id, new Set());
    succSets.set(node.id, new Set());
  }
  for (const edge of edges) {
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) {
      continue;
    }
    if (edge.source === edge.target) {
      continue;
    }
    predSets.get(edge.target)?.add(edge.source);
    succSets.get(edge.source)?.add(edge.target);
  }
  const byOrderIndex = (a: string, b: string): number =>
    (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0);
  const preds = new Map<string, string[]>();
  const succs = new Map<string, string[]>();
  for (const node of nodes) {
    preds.set(node.id, [...(predSets.get(node.id) ?? [])].sort(byOrderIndex));
    succs.set(node.id, [...(succSets.get(node.id) ?? [])].sort(byOrderIndex));
  }
  return { preds, succs };
}

function extractHandoff(content: string): string {
  const match = content.match(/<handoff>([\s\S]*?)<\/handoff>/i);
  const raw = match?.[1]?.trim() ?? "";
  if (raw) {
    return raw;
  }
  // 兜底：模型没有输出标签时，取最后一个非空段落作为交接文档。
  const paragraphs = content
    .split(/\n\s*\n/)
    .filter((paragraph) => paragraph.trim().length > 0);
  return paragraphs.at(-1)?.trim() ?? "";
}

function buildNodePrompt(
  node: WorkflowNodeItem,
  handoffs: NodeHandoffInput[],
): string {
  const parts: string[] = [];
  parts.push(`# ${node.label || node.name}`.trim());
  if (node.description.trim()) {
    parts.push(node.description.trim());
  }
  parts.push(node.prompt.trim());
  // 空内容先过滤；单前驱保持「上一个节点」的既有格式（与历史 prompt
  // 逐字节一致），多前驱输出按前驱 orderIndex 排序的分节合并文档。
  const usableHandoffs = handoffs.filter((handoff) => handoff.content.trim());
  if (usableHandoffs.length === 1) {
    parts.push(
      `\n\n## 上一个节点的交接文档\n\n${usableHandoffs[0].content.trim()}`,
    );
  } else if (usableHandoffs.length > 1) {
    const sections = usableHandoffs
      .map(
        (handoff) =>
          `## 前置节点「${handoff.label}」的交接文档\n\n${handoff.content.trim()}`,
      )
      .join("\n\n");
    parts.push(
      `\n\n## 前置节点的交接文档\n\n本节点有多个前置节点，以下是各前置节点的交接文档，请综合全部信息后再执行本节点。\n\n${sections}`,
    );
  }
  parts.push(NODE_HANDOFF_REQUIREMENT);
  return parts.join("\n\n");
}

function createNodeConversationId(): string {
  return `wf-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 节点失败后的交接要求（续跑提示词与首跑提示词共用同一段要求）。 */
const NODE_HANDOFF_REQUIREMENT =
  "\n\n## 工作流节点执行要求\n当你完成这个节点的全部工作后，必须在回复的最后输出交接文档，格式如下：\n\n<handoff>\n与你之后节点需要的信息，例如：完成了什么、关键文件路径、决策、证据（构建/诊断结果）、下一步建议。\n</handoff>\n\n请直接输出交接文档到 <handoff> 标签中，不要添加额外说明。";

/** 续跑提示词：发送到失败节点的原会话，让节点带着已有上下文继续完成工作。 */
function buildResumePrompt(
  node: WorkflowNodeItem,
  continuePrompt: string,
): string {
  const parts: string[] = [
    `你之前执行的节点「${node.label || node.name}」未能完成，工作流已在此暂停，现在请求你继续。`,
  ];
  if (continuePrompt.trim()) {
    parts.push(`## 继续要求\n\n${continuePrompt.trim()}`);
  } else {
    parts.push(
      "请从上次中断的地方继续完成本节点的全部工作，不要重做已完成的步骤。",
    );
  }
  parts.push(NODE_HANDOFF_REQUIREMENT.trim());
  return parts.join("\n\n");
}

/**
 * 创建 workflow 执行器。与 createSubAgentActivation 同构：闭包持有 ctx 与
 * 工具授权入口，节点会话在 ctx 上以真实主会话身份运行增量消息 agent loop。
 */
export function createWorkflowRunner(
  deps: WorkflowRunnerDeps,
): WorkflowRunExecutor {
  const {
    ctx,
    requestToolAuthorizations,
    executeSubAgentActivation,
    executeSubAgentMainTool,
  } = deps;
  // 同一父会话只允许一个执行中的 runner（防止重复点击/并发启动）。
  const runners = new Map<string, Promise<WorkflowRunOutcome>>();

  // Flow 事件与 run 进度持久化工厂：runWorkflow / resumeWorkflow 共用。
  // origin/originInteractionId 标记本次 run 的发起者：同 flow 的多张卡片
  // （generate 卡片 + 若干 resume 卡片）据此做画布宿主切换。
  const createFlowEmit =
    (
      parentConversationId: string,
      interactionId: string,
      origin: "run" | "resume",
      originInteractionId: string,
    ): FlowEmit =>
    (detail) => {
      emitProgress({
        parentConversationId,
        interactionId,
        origin,
        originInteractionId,
        ...detail,
      });
    };

  /** 将 run 级进度持久化到 workflow_runs（跨重启恢复 + 断点续跑依据）。
   *  并行节点完成时按记账顺序经内部 promise 链串行落盘，防并发乱序。 */
  const createFlowPersistRun = (options: RunnerOptions): FlowPersistRun => {
    let writeChain: Promise<void> = Promise.resolve();
    return (
      runStatus,
      currentIndex,
      lastHandoff,
      tokens,
      flowCheckpointId,
      errorMessage = "",
    ) => {
      // 串行链：上一笔写完才写下一笔
      writeChain = writeChain.then(async () => {
        try {
          await window.snow.upsertWorkflowRun(
            options.parentConversationId,
            options.interactionId,
            runStatus,
            currentIndex,
            lastHandoff,
            tokens,
            flowCheckpointId,
            options.directoryId,
            errorMessage,
          );
        } catch (error) {
          // 持久化失败不阻断执行：run 状态仍可从节点会话记录部分恢复
          console.warn(
            `[workflow] run persist failed: parentConversationId=${options.parentConversationId} flowId=${options.interactionId}`,
            error,
          );
        }
      });
    };
  };

  // 断点续跑：读取本 flow 的 workflow_runs 记录，恢复上次执行进度。
  // 已完成的节点（workflow_node_sessions 中 run_status = completed）直接
  // 跳过，从上次中断/失败的节点继续；lastHandoff 与 token 累计一并恢复。
  const loadResumeState = async (
    key: string,
    interactionId: string,
  ): Promise<{
    handoff: string;
    tokens: number;
    /** 落盘记录回读：会话 id 一并带回，skip 回填 summary 用。 */
    completedByNode: Map<string, { handoff: string; conversationId: string }>;
  }> => {
    try {
      const run = await window.snow.getWorkflowRun(key, interactionId);
      if (!run || run.runStatus === "completed" || run.currentNodeIndex <= 0) {
        return {
          handoff: "",
          tokens: 0,
          completedByNode: new Map(),
        };
      }
      const records = await window.snow.listWorkflowNodeSessions(key);
      const flowRecords = records.filter(
        (record) => record.flowId === interactionId,
      );
      const completedByNode = new Map<
        string,
        { handoff: string; conversationId: string }
      >();
      for (const record of flowRecords) {
        if (record.runStatus === "completed" && record.nodeId) {
          completedByNode.set(record.nodeId, {
            handoff: record.handoffContent,
            conversationId: record.conversationId,
          });
        }
      }
      return {
        handoff: run.lastHandoff,
        tokens: run.totalTokens,
        completedByNode,
      };
    } catch {
      return {
        handoff: "",
        tokens: 0,
        completedByNode: new Map(),
      };
    }
  };

  /** 节点失败时登记续跑上下文（workflow-resume 原会话续跑的依据）。 */
  const registerFailedFlow = (
    flowKey: string,
    options: RunnerOptions,
    node: WorkflowNodeItem,
    flowCheckpointId: string,
    conversationId: string,
  ): void => {
    if (!conversationId) {
      return;
    }
    failedFlows.set(flowKey, {
      directoryId: options.directoryId,
      sessionApiProfile: options.sessionApiProfile ?? "",
      sessionModel: options.sessionModel ?? "",
      sessionThinkingStrength: options.sessionThinkingStrength ?? null,
      nodes: options.nodes,
      edges: options.edges,
      onNodeConversationCreated: options.onNodeConversationCreated,
      flowCheckpointId,
      failedNodeId: node.id,
      failedConversationId: conversationId,
    });
  };

  const runWorkflow = (options: RunnerOptions): Promise<WorkflowRunOutcome> => {
    const key = options.parentConversationId;
    const flowKey = runnerRegistryKey(key, options.interactionId);
    // 并发守卫：同一 flow 已有 runner 时直接复用其结果，绝不并发执行。
    const existing = runners.get(flowKey);
    if (existing) {
      return existing;
    }
    const emit = createFlowEmit(
      key,
      options.interactionId,
      "run",
      options.interactionId,
    );
    const persistRun = createFlowPersistRun(options);
    // 运行前重置节点状态为 pending。
    for (const node of options.nodes) {
      node.runStatus = "pending";
      node.errorMessage = "";
      node.conversationId = "";
      node.handoffContent = "";
    }
    emit({ status: "running" });

    // Flow 级文件检查点：flow 首节点执行前拍摄（空 manifest），节点工具经
    // callMcpTool 的 checkpointIds 参数在此 checkpoint 上做 before 捕获。
    // 回滚父会话时恢复它即可撤销节点的全部文件改动；创建失败降级为无
    // checkpoint（回滚仅清理会话数据，不影响文件）。
    const createFlowCheckpoint = async (): Promise<string> => {
      try {
        const projectSessionDirPath = directoryIdToPath(options.directoryId);
        const workDir = await resolveConversationWorkspacePath(
          options.parentConversationId,
          options.directoryId,
          projectSessionDirPath,
          ctx.sessionsRefData.current.get(key)?.worktreeMode ?? false,
        );
        if (!workDir) {
          return "";
        }
        return await window.snow.createCheckpoint(workDir);
      } catch {
        return "";
      }
    };

    const runner: Promise<WorkflowRunOutcome> = (async () => {
      const flowCheckpointId = await createFlowCheckpoint();
      // checkpoint 创建期间 run 可能已被取消（用户中止/回滚）：清理后直接退出。
      if (ctx.sessionsRefData.current.get(key)?.isSending === false) {
        if (flowCheckpointId) {
          deleteCheckpoints([flowCheckpointId]);
        }
        emit({
          status: "failed",
          error: "Workflow was cancelled before start",
        });
        return {
          success: false,
          summary: [],
          error: "Workflow was cancelled before start",
        };
      }
      // 执行顺序由 Rust 端校验（拓扑收敛的唯一实现）：环/非法图时
      // resolveExecutionOrder 已回退为输入顺序（validated=false），
      // 前端不再自行实现拓扑排序。
      const { order, validated } = await resolveExecutionOrder(
        options.nodes,
        options.edges,
      );
      const resume = await loadResumeState(key, options.interactionId);
      return runFlowNodes({
        flowKey,
        options,
        emit,
        persistRun,
        flowCheckpointId,
        order,
        validated,
        nodesById: new Map(options.nodes.map((node) => [node.id, node])),
        completedByNode: resume.completedByNode,
        resumeByNode: new Map(),
        handoff: resume.handoff,
        totalTokens: resume.tokens,
      });
    })().finally(() => {
      activeRuns.delete(flowKey);
      activeRunNodeStates.delete(flowKey);
      runners.delete(flowKey);
    });
    runners.set(flowKey, runner);
    activeRuns.set(flowKey, {
      origin: "run",
      originInteractionId: options.interactionId,
    });
    return runner;
  };

  /** 从失败节点原会话续跑：发送继续提示词到原会话，完成后继续后续节点。 */
  const resumeWorkflow = (params: {
    parentConversationId: string;
    interactionId: string;
    /** 触发续跑的 workflow-resume 工具调用 id（画布宿主切换依据）。 */
    originInteractionId: string;
    continuePrompt?: string;
  }): Promise<WorkflowRunOutcome> => {
    const key = params.parentConversationId;
    const flowKey = runnerRegistryKey(key, params.interactionId);
    const failed = failedFlows.get(flowKey);
    if (!failed) {
      return Promise.resolve({
        success: false,
        summary: [],
        error:
          "No resumable failed node for this flowId. The failed-node context only lives until the app restarts; ask the user to press Continue on the workflow card (breakpoint re-run) or re-run the workflow.",
      });
    }
    const existing = runners.get(flowKey);
    if (existing) {
      return existing;
    }
    const resumeNode = failed.nodes.find(
      (item) => item.id === failed.failedNodeId,
    );
    if (!resumeNode) {
      return Promise.resolve({
        success: false,
        summary: [],
        error: "The failed node no longer exists in this workflow graph",
      });
    }
    // failedFlows 持有执行时的节点对象引用：已完成节点的 runStatus/handoff
    // 仍然准确，据此重建 RunnerOptions。
    const options: RunnerOptions = {
      parentConversationId: key,
      interactionId: params.interactionId,
      directoryId: failed.directoryId,
      sessionApiProfile: failed.sessionApiProfile,
      sessionModel: failed.sessionModel,
      sessionThinkingStrength: failed.sessionThinkingStrength,
      nodes: failed.nodes,
      edges: failed.edges,
      onNodeConversationCreated: failed.onNodeConversationCreated,
    };
    const emit = createFlowEmit(
      key,
      params.interactionId,
      "resume",
      params.originInteractionId,
    );
    const persistRun = createFlowPersistRun(options);
    const runner: Promise<WorkflowRunOutcome> = (async () => {
      emit({ status: "running" });
      const { order, validated } = await resolveExecutionOrder(
        failed.nodes,
        failed.edges,
      );
      const completedByNode = new Map<
        string,
        { handoff: string; conversationId: string }
      >();
      for (const item of failed.nodes) {
        if (item.runStatus === "completed") {
          completedByNode.set(item.id, {
            handoff: item.handoffContent,
            conversationId: item.conversationId,
          });
        }
      }
      // 续跑注入：失败节点复用原会话，继续提示词沿用其全部上下文；
      // resume 模式不消费 handoff（节点已带着原始需求与执行历史）。
      const resumeByNode = new Map<
        string,
        { conversationId: string; prompt: string }
      >([
        [
          failed.failedNodeId,
          {
            conversationId: failed.failedConversationId,
            prompt: buildResumePrompt(resumeNode, params.continuePrompt ?? ""),
          },
        ],
      ]);
      return runFlowNodes({
        flowKey,
        options,
        emit,
        persistRun,
        // 复用原 flow checkpoint：节点已做的文件改动捕获在它上面，续跑的
        // 新改动继续捕获进去，回滚语义保持完整。
        flowCheckpointId: failed.flowCheckpointId,
        order,
        validated,
        nodesById: new Map(failed.nodes.map((node) => [node.id, node])),
        completedByNode,
        resumeByNode,
        handoff: "",
        totalTokens: 0,
      });
    })().finally(() => {
      activeRuns.delete(flowKey);
      activeRunNodeStates.delete(flowKey);
      runners.delete(flowKey);
    });
    runners.set(flowKey, runner);
    activeRuns.set(flowKey, {
      origin: "resume",
      originInteractionId: params.originInteractionId,
    });
    return runner;
  };

  /** 共用执行核心：frontier 并发调度未完成节点（依赖就绪即启动，无并发
   *  上限，所有就绪节点同时执行）；首个失败即 fail-fast 停止启动新节点，
   *  在途节点自然跑完；图校验失败时 frontier 排空后按输入顺序串行补跑。 */
  const runFlowNodes = async (params: {
    flowKey: string;
    options: RunnerOptions;
    emit: FlowEmit;
    persistRun: FlowPersistRun;
    flowCheckpointId: string;
    /** 执行顺序：validated=true 为 Rust 拓扑序（兼作就绪队列的确定性
     *  优先级）；否则为输入顺序回退。 */
    order: string[];
    /** 图校验是否通过：false 时启用降级串行补跑（环/非法图）。 */
    validated: boolean;
    nodesById: Map<string, WorkflowNodeItem>;
    /** 已完成节点（跳过执行）：nodeId -> { handoff, conversationId }。 */
    completedByNode: Map<string, { handoff: string; conversationId: string }>;
    /** 复用原会话续跑的节点：nodeId -> { conversationId, prompt }。 */
    resumeByNode: Map<string, { conversationId: string; prompt: string }>;
    /** run 级兜底 handoff：仅注入无前驱的根节点（断点续跑场景），
     *  也是降级串行补跑线性链的起点。 */
    handoff: string;
    totalTokens: number;
  }): Promise<WorkflowRunOutcome> => {
    const { flowKey, options, emit, persistRun, flowCheckpointId } = params;
    let overallFailed = false;
    let firstFailureMessage = "";
    let totalTokens = params.totalTokens;
    const summary: WorkflowRunOutcome["summary"] = [];
    // 跳过已完成节点：按「已完成节点 id」匹配（不按 index——用户可能增删
    // 节点导致顺序变化）。completedCount 表示「累计已完成节点数」，作为
    // run 进度（currentNodeIndex）持久化，供下次断点续跑定位。
    const skipped = new Set<string>();
    for (const nodeId of params.order) {
      const node = params.nodesById.get(nodeId);
      if (!node) {
        continue;
      }
      const completed = params.completedByNode.get(nodeId);
      if (completed === undefined) {
        continue;
      }
      node.runStatus = "completed";
      node.errorMessage = "";
      node.handoffContent = completed.handoff;
      // 断点续跑：runWorkflow 已重置 conversationId，从落盘记录回填
      node.conversationId = completed.conversationId;
      skipped.add(nodeId);
      setActiveNodeRunState(flowKey, nodeId, "completed");
      summary.push({
        nodeId: node.id,
        label: node.label || node.name,
        status: "completed",
        conversationId: node.conversationId,
        handoff: completed.handoff,
        tokens: 0,
      });
    }
    let completedCount = skipped.size;
    if (completedCount > 0) {
      emit({ status: "running" });
    }

    // frontier 并发调度：依赖就绪（剩余前驱数为 0）且未 skip 的节点并发
    // 启动；节点完成→同步块内后继入度递减→归零按 orderIndex 入队。
    // completedHandoffs 是合并 handoff 的唯一来源：断点续跑已完成节点
    // 预填 + 本次运行完成节点实时写入。
    const completedHandoffs = new Map<string, string>(
      [...params.completedByNode].map(([id, entry]): [string, string] => [
        id,
        entry.handoff,
      ]),
    );
    const orderIndex = new Map(params.order.map((id, index) => [id, index]));
    // lastHandoff 落盘统一取 orderIndex 最大的已完成节点（确定性）。
    const lastHandoffNow = (): string => {
      let handoff = "";
      let bestIndex = -1;
      for (const node of options.nodes) {
        if (node.runStatus !== "completed") {
          continue;
        }
        const index = orderIndex.get(node.id) ?? -1;
        if (index > bestIndex) {
          bestIndex = index;
          handoff = node.handoffContent;
        }
      }
      return handoff;
    };
    const { preds, succs } = buildGraphAdjacency(
      options.nodes,
      options.edges,
      orderIndex,
    );
    // 初始剩余前驱数：已完成前驱一次性扣除（空 handoff 也占依赖位）。
    const remaining = new Map<string, number>();
    for (const node of options.nodes) {
      remaining.set(
        node.id,
        (preds.get(node.id) ?? []).filter(
          (predId) => completedHandoffs.get(predId) === undefined,
        ).length,
      );
    }
    const launched = new Set<string>();
    const running = new Set<string>();
    const ready: string[] = [];
    const enqueueReady = (nodeId: string): void => {
      if (skipped.has(nodeId) || launched.has(nodeId)) {
        return;
      }
      if ((remaining.get(nodeId) ?? 0) !== 0) {
        return;
      }
      if (ready.includes(nodeId)) {
        return;
      }
      ready.push(nodeId);
      ready.sort((a, b) => (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0));
    };
    for (const node of options.nodes) {
      enqueueReady(node.id);
    }
    const nodeRunners = new Map<string, Promise<void>>();
    let settleScheduler: (() => void) | undefined;
    // frontier 排空条件：无在途节点，且就绪队列空或已 fail-fast。
    const maybeDrain = (): void => {
      if (running.size === 0 && (ready.length === 0 || overallFailed)) {
        settleScheduler?.();
      }
    };

    const buildHandoffInputs = (node: WorkflowNodeItem): NodeHandoffInput[] => {
      const predIds = preds.get(node.id) ?? [];
      if (predIds.length === 0) {
        // 无前驱（根）节点：仅接受 run 级兜底 handoff（断点续跑场景）。
        return params.handoff.trim()
          ? [{ label: "", content: params.handoff }]
          : [];
      }
      return predIds.map((predId) => {
        const predNode = params.nodesById.get(predId);
        return {
          label: predNode?.label || predNode?.name || predId,
          content: completedHandoffs.get(predId) ?? "",
        };
      });
    };

    // run 进度落盘统一规则：每完成一个节点持久化一次进度；失败后迟到
    // 完成不得把 run 状态写回 running。失败节点不计入完成数（否则断点
    // 续跑会把失败节点误跳过）。
    const persistProgress = (): void => {
      if (overallFailed) {
        persistRun(
          "failed",
          completedCount,
          lastHandoffNow(),
          totalTokens,
          flowCheckpointId,
          firstFailureMessage,
        );
        return;
      }
      persistRun(
        "running",
        completedCount,
        lastHandoffNow(),
        totalTokens,
        flowCheckpointId,
      );
    };

    // 单节点执行与完成记账：共享状态更新全部在第一个 await 前的同步块
    // 完成（并发安全纪律），随后落盘节点会话、发完成事件、继续泵调度。
    const runNode = async (
      node: WorkflowNodeItem,
      handoffInputs: NodeHandoffInput[],
    ): Promise<void> => {
      const nodeId = node.id;
      try {
        const result = await executeNode(
          options,
          node,
          handoffInputs,
          flowCheckpointId,
          params.resumeByNode.get(nodeId),
          // 会话就绪回调：节点会话 id 在 executeNode 内确定（新节点生成/
          // 续跑复用原会话），此处补发携带 conversationId 的 running 事件，
          // 画布节点点击跳会话即时可用（否则运行中节点要等完成事件才能
          // 拿到会话 id），并写回 runner 侧节点对象供失败登记等使用。
          (conversationId) => {
            node.conversationId = conversationId;
            emit({ status: "running", nodeId, conversationId });
          },
        );
        // 同步记账块：节点状态、summary、token、completedHandoffs、
        // 后继入度与 running 集合一次性更新完毕。
        const isFirstFailure = result.failed && !overallFailed;
        node.conversationId = result.conversationId;
        node.handoffContent = result.failed ? "" : result.handoff;
        node.runStatus = result.failed ? "failed" : "completed";
        node.errorMessage = result.failed
          ? (result.error ?? "Node failed")
          : "";
        setActiveNodeRunState(flowKey, nodeId, node.runStatus);
        summary.push({
          nodeId: node.id,
          label: node.label || node.name,
          status: node.runStatus,
          conversationId: result.conversationId,
          handoff: node.handoffContent,
          tokens: result.tokenCount,
        });
        totalTokens += result.tokenCount;
        if (result.failed) {
          // fail-fast：failedFlows / run 落盘 / outcome.failedNode 全部
          // 冻结在首个失败节点；迟到失败只落盘节点会话 + 发事件。
          if (isFirstFailure) {
            overallFailed = true;
            firstFailureMessage = node.errorMessage;
            persistRun(
              "failed",
              completedCount,
              lastHandoffNow(),
              totalTokens,
              flowCheckpointId,
              node.errorMessage,
            );
            registerFailedFlow(
              flowKey,
              options,
              node,
              flowCheckpointId,
              result.conversationId,
            );
          }
        } else {
          completedHandoffs.set(nodeId, result.handoff);
          completedCount += 1;
          persistProgress();
        }
        for (const succId of succs.get(nodeId) ?? []) {
          const count = (remaining.get(succId) ?? 0) - 1;
          remaining.set(succId, count);
          if (count === 0) {
            enqueueReady(succId);
          }
        }
        running.delete(nodeId);
        await window.snow
          .updateWorkflowNodeSession(
            result.conversationId,
            node.runStatus === "completed" ? "completed" : "failed",
            node.errorMessage,
            node.handoffContent,
          )
          .catch((error) => {
            // 非致命：记账已在内存完成，失败会导致重启后重复执行该节点
            console.warn(
              `[workflow] node session persist failed: nodeId=${nodeId} conversationId=${result.conversationId}`,
              error,
            );
          });
        // 节点状态落盘后立即刷新侧边栏的树形数据（workflowNodeMap 重查）。
        // updateWorkflowNodeSession 只写 bookkeeping 表，不会触发会话
        // upsert/版本递增，若不主动刷新，用户手动中止后节点树会
        // 停留在旧的 running（loading）状态。这里只 bump 树版本，主会话
        // 列表未变化，不重拉列表（否则整个会话区域会闪一次 loading）。
        ctx.setConversationTreeVersion((version) => version + 1);
        emit({
          status: "running",
          nodeId,
          nodeStatus: result.failed ? "failed" : "completed",
          conversationId: result.conversationId,
          ...(result.failed ? { error: node.errorMessage } : {}),
        });
        pump();
        maybeDrain();
      } catch (error) {
        // 同步记账块：与完成路径同纪律（首个失败才登记 run/续跑上下文），
        // catch 路径不 push summary（保持既有不对称语义）。
        const isFirstFailure = !overallFailed;
        node.runStatus = "failed";
        node.errorMessage = getErrorMessage(error);
        if (isFirstFailure) {
          overallFailed = true;
          firstFailureMessage = node.errorMessage;
          persistRun(
            "failed",
            completedCount,
            lastHandoffNow(),
            totalTokens,
            flowCheckpointId,
            node.errorMessage,
          );
        }
        setActiveNodeRunState(flowKey, nodeId, "failed");
        for (const succId of succs.get(nodeId) ?? []) {
          const count = (remaining.get(succId) ?? 0) - 1;
          remaining.set(succId, count);
          if (count === 0) {
            enqueueReady(succId);
          }
        }
        running.delete(nodeId);
        // 节点会话已创建（执行中途抛错）：将失败状态落盘并刷新侧边栏树形
        // 数据，避免节点树停留在 running（loading）状态。
        if (node.conversationId) {
          await window.snow
            .updateWorkflowNodeSession(
              node.conversationId,
              "failed",
              node.errorMessage,
              "",
            )
            .catch((error) => {
              // 非致命：落盘失败不阻断 workflow 收尾，仅告警
              console.warn(
                `[workflow] node session persist failed: nodeId=${nodeId} conversationId=${node.conversationId}`,
                error,
              );
            });
          ctx.setConversationTreeVersion((version) => version + 1);
        }
        emit({
          status: "running",
          nodeId,
          nodeStatus: "failed",
          error: node.errorMessage,
        });
        // 会话已存在才有续跑价值（resume 节点抛错时 conversationId
        // 仍是原会话；全新节点执行前抛错则无上下文可续）。
        if (isFirstFailure) {
          registerFailedFlow(
            flowKey,
            options,
            node,
            flowCheckpointId,
            node.conversationId,
          );
        }
        pump();
        maybeDrain();
      }
    };

    let degradedSerial = false;
    // 泵调度：就绪队列按序一次性全量排空（无并发上限）。双启动防护 =
    // launched 集合 + 入度归零才入队；fail-fast 后不再启动任何新节点。
    const pump = (): void => {
      if (degradedSerial) {
        return;
      }
      while (!overallFailed && ready.length > 0) {
        const nodeId = ready.shift();
        if (!nodeId || launched.has(nodeId) || skipped.has(nodeId)) {
          continue;
        }
        const node = params.nodesById.get(nodeId);
        if (!node) {
          continue;
        }
        launched.add(nodeId);
        running.add(nodeId);
        node.runStatus = "running";
        setActiveNodeRunState(flowKey, nodeId, "running");
        emit({ status: "running", nodeId });
        nodeRunners.set(nodeId, runNode(node, buildHandoffInputs(node)));
      }
    };

    // frontier 阶段：调度至排空（或 fail-fast）。排空后等待全部在途
    // runner 完整收尾（落盘 + 事件尾巴），迟到完成的兄弟已计入进度。
    await new Promise<void>((resolve) => {
      settleScheduler = resolve;
      pump();
      maybeDrain();
    });
    await Promise.allSettled(Array.from(nodeRunners.values()));

    // 降级兜底：图校验失败（环/非法图回退输入顺序）且未失败时，对
    // frontier 排空仍未调度的节点按输入顺序串行补跑（线性 handoff 链），
    // 绝不死锁、绝不丢节点；validated=true 时排空残留 = 前驱失败，
    // fail-fast 下绝不补跑。
    if (!params.validated && !overallFailed) {
      degradedSerial = true;
      // 链起点：有已完成节点取最新交接（与 lastHandoff 落盘同语义），
      // 纯环图无完成节点时回落 params.handoff（与旧行为一致）。
      let linearHandoff = lastHandoffNow() || params.handoff;
      for (const nodeId of params.order) {
        if (skipped.has(nodeId) || launched.has(nodeId)) {
          continue;
        }
        const node = params.nodesById.get(nodeId);
        if (!node) {
          continue;
        }
        launched.add(nodeId);
        node.runStatus = "running";
        setActiveNodeRunState(flowKey, nodeId, "running");
        emit({ status: "running", nodeId });
        await runNode(
          node,
          linearHandoff.trim() ? [{ label: "", content: linearHandoff }] : [],
        );
        if (overallFailed) {
          break;
        }
        linearHandoff = node.handoffContent;
      }
    }
    emit({ status: overallFailed ? "failed" : "completed" });
    persistRun(
      overallFailed ? "failed" : "completed",
      completedCount,
      lastHandoffNow(),
      totalTokens,
      flowCheckpointId,
      overallFailed ? "One or more nodes failed" : "",
    );
    // 失败详情回传主流程：主流程据此向用户说明失败点，并可通过
    // workflow-resume 原会话续跑；flow 跑完时清除续跑上下文。
    const failedEntry = overallFailed ? failedFlows.get(flowKey) : undefined;
    const failedNodeItem = failedEntry
      ? params.nodesById.get(failedEntry.failedNodeId)
      : undefined;
    if (!overallFailed) {
      failedFlows.delete(flowKey);
    }
    const failedNodeDetail =
      overallFailed && failedEntry
        ? {
            flowId: options.interactionId,
            nodeId: failedEntry.failedNodeId,
            label:
              failedNodeItem?.label ||
              failedNodeItem?.name ||
              failedEntry.failedNodeId,
            conversationId: failedEntry.failedConversationId,
            error: failedNodeItem?.errorMessage || "Node failed",
          }
        : undefined;
    return {
      success: !overallFailed,
      summary,
      totalTokens,
      ...(overallFailed
        ? {
            error: failedNodeDetail?.error || "One or more nodes failed",
            ...(failedNodeDetail
              ? { failedNode: failedNodeDetail, resumable: true }
              : {}),
          }
        : {}),
    };
  };

  /** 单节点执行：建主会话 → 注册内存会话 → 增量消息 agent loop → 收尾。 */
  const executeNode = async (
    options: RunnerOptions,
    node: WorkflowNodeItem,
    handoffs: NodeHandoffInput[],
    flowCheckpointId: string,
    /** 续跑注入：复用失败节点的原会话，改发继续提示词。 */
    resume?: { conversationId: string; prompt: string },
    /** 会话就绪回调（已创建/复用并落 running 后触发）。 */
    onSessionReady?: (conversationId: string) => void,
  ): Promise<{
    conversationId: string;
    handoff: string;
    failed: boolean;
    error?: string;
    tokenCount: number;
  }> => {
    const parentConversationId = options.parentConversationId;
    const dirId = options.directoryId;
    const parentWorktreeMode =
      ctx.sessionsRefData.current.get(parentConversationId)?.worktreeMode ??
      false;
    const conversationId = resume?.conversationId ?? createNodeConversationId();
    // 登记活跃节点：主会话中断/删除时据此级联停止本节点。
    let set = activeNodeSessions.get(parentConversationId);
    if (!set) {
      set = new Set<string>();
      activeNodeSessions.set(parentConversationId, set);
    }
    set.add(conversationId);
    // 节点未单独选择配置时跟随父会话自身的配置（会话可独立改配置）；
    // 会话也没有时留空，由 Rust 端回落全局 active 配置。
    const requestedApiProfile =
      node.apiProfile.trim() || options.sessionApiProfile?.trim() || "";
    const apiSnapshot = await ctx.getActiveApiConfig(
      requestedApiProfile || undefined,
    );
    const effectiveApiProfile =
      requestedApiProfile || apiSnapshot?.profileName.trim() || "";
    // 思考强度：沿用父会话本次运行捕获的用户选择（输入区可能已改成与
    // Profile 默认不同的档位）；该档位不被解析后 Profile 的请求方法支持时，
    // 由 resolveEffectiveThinkingValue 回落 Profile 自身配置值。
    // 初始快照作为默认；运行中会话级切换会覆盖后续请求。
    const thinkingStrength = apiSnapshot
      ? resolveEffectiveThinkingValue(
          apiSnapshot,
          options.sessionThinkingStrength,
        )
      : undefined;
    const responsesFastMode = apiSnapshot
      ? getResponsesFastModeFromConfig(apiSnapshot)
      : undefined;
    const effectiveModel =
      (node.apiProfile.trim()
        ? node.model.trim()
        : node.model.trim() || options.sessionModel?.trim()) ||
      apiSnapshot?.advancedModel.trim() ||
      "";

    // 节点会话是真实主会话：DB 记录 + bookkeeping 行一次建好。
    // flow_id = interactionId，多 flow 卡片的恢复数据按它隔离；
    // flow_checkpoint_id = flow 级文件检查点，回滚恢复时撤销节点文件改动。
    // 续跑模式跳过创建：复用失败节点的原会话（完整上下文仍在其中）。
    if (!resume) {
      await window.snow.createWorkflowNodeSession(
        conversationId,
        parentConversationId,
        options.interactionId,
        flowCheckpointId,
        node.id,
        node.label || node.name,
        dirId,
        effectiveApiProfile,
        effectiveModel,
      );
    }
    const nodeWorktreeMode = await inheritConversationWorktreeBinding(
      parentConversationId,
      conversationId,
      dirId,
      parentWorktreeMode,
    );
    if (!resume) {
      options.onNodeConversationCreated?.(conversationId);
    }
    await window.snow.updateWorkflowNodeSession(
      conversationId,
      "running",
      "",
      "",
    );
    // 节点转 running 后立即刷新侧边栏树形数据（workflowNodeMap 重查最新
    // run_status）：节点图标进入 loading。续跑复用原会话没有"新建会话"
    // 的刷新回调（onNodeConversationCreated），不 bump 会停留在上轮
    // 终态（如失败图标），看起来节点没有恢复执行。
    ctx.setConversationTreeVersion((version) => version + 1);
    // 会话就绪（新节点已创建 / 续跑复用原会话）：通知调用方补发携带
    // conversationId 的 running 事件，画布节点点击跳会话即时可用。
    onSessionReady?.(conversationId);
    if (!resume) {
      try {
        const record = await window.snow.getChatConversation(conversationId);
        if (record) {
          ctx.setUpsertedConversation({ record, timestamp: Date.now() });
        }
      } catch {
        // 侧边栏 upsert 失败不阻塞节点执行
      }
    }

    // 注册内存会话并进入发送状态（与子代理激活一致）。
    ctx.ensureSession(conversationId, dirId || undefined);
    const sessionRef = ctx.sessionsRefData.current.get(conversationId);
    if (sessionRef) {
      sessionRef.isSending = true;
      sessionRef.isAbortRequested = false;
      sessionRef.worktreeMode = nodeWorktreeMode;
      sessionRef.activeSendOptions = {
        apiProfile: effectiveApiProfile || undefined,
        model: effectiveModel || undefined,
        thinkingStrength,
        responsesFastMode,
      };
    }
    ctx.updateSessionField(conversationId, "isStreaming", true);
    resetRunStreamMetrics(ctx, conversationId);
    ctx.updateSessionField(conversationId, "streamStartedAt", Date.now());
    ctx.addStreamingId(conversationId);

    // Hook 闸门上下文：节点是独立会话，共用主 loop 同一套 hook 语义。
    const nodeHookCwd = directoryIdToPath(dirId) ?? ctx.directoryPath ?? "";
    const hookDeps: HookGateDeps = {
      ctx,
      sessionKey: conversationId,
      projectId: dirId,
      cwd: nodeHookCwd,
      awaitHookDecision: createAwaitHookDecision(ctx),
    };

    let tokenCount = 0;

    // 取消检查：节点自身被用户中止，或父会话 run 已结束/被中止。
    const isNodeCancelled = (): boolean => {
      const nodeRef = ctx.sessionsRefData.current.get(conversationId);
      if (nodeRef?.isAbortRequested) {
        return true;
      }
      const parentRef = ctx.sessionsRefData.current.get(parentConversationId);
      return !parentRef?.isSending || parentRef.isAbortRequested;
    };

    // 用户强行发送（sendPendingMessageNow 暂存 forceSendMessages 后 handleAbort）
    // 触发的中止：与普通中止不同，节点不据此失败——软结束当前回合，由下方
    // force-send 循环在本节点会话内以新回合继续（与子代理 subAgentRunLoop 的
    // forceSendAbort 处理同构）。
    const isNodeForceSendAborted = (): boolean => {
      const nodeRef = ctx.sessionsRefData.current.get(conversationId);
      return (
        nodeRef?.isAbortRequested === true && nodeRef?.forceSendAbort === true
      );
    };

    let activeCheckpointId: string | undefined;
    let activeCheckpointWorkDir: string | undefined;
    const createPendingCheckpoint = async (): Promise<string | undefined> => {
      const workDir = await resolveConversationWorkspacePath(
        conversationId,
        dirId,
        directoryIdToPath(dirId) ?? ctx.directoryPath,
      );
      if (!workDir || isNodeCancelled()) return undefined;
      activeCheckpointWorkDir = workDir;
      return window.snow.createCheckpoint(workDir).catch(() => undefined);
    };
    const appendPendingUsers = (
      messages: WorkflowUserMessage[],
      checkpointId?: string,
    ): {
      requestMessages: WorkflowUserMessage[];
      messageIds: string[];
    } => {
      const entries = messages.map((message) => ({
        ...message,
        id: createMessageId("user"),
        checkpointId,
        timestamp: formatMessageTime(),
        status: "sent" as const,
      }));
      const ref = ctx.sessionsRefData.current.get(conversationId);
      if (ref) {
        ref.activeTaskMessages = [
          ...(ref.activeTaskMessages ?? []),
          ...messages,
        ];
        activeCheckpointId = checkpointId;
        if (checkpointId) {
          ref.checkpointIds.push(checkpointId);
        }
      }
      ctx.updateSessionMessages(conversationId, (currentMessages) => [
        ...currentMessages,
        ...entries,
      ]);
      return {
        requestMessages: messages,
        messageIds: entries.map((entry) => entry.id),
      };
    };
    const consumeNodeSteering = async (): Promise<WorkflowUserMessage[]> => {
      if (!hasPendingSteering(ctx, conversationId) || isNodeCancelled())
        return [];
      const checkpointId = await createPendingCheckpoint();
      const items = isNodeCancelled()
        ? []
        : takePendingSteering(ctx, conversationId);
      if (!items.length) {
        if (checkpointId) deleteCheckpoints([checkpointId]);
        return [];
      }
      return appendPendingUsers(
        items.map((item) => ({
          role: "user",
          content: item.text,
          origin: item.options.origin ?? "unknown",
        })),
        checkpointId,
      ).requestMessages;
    };

    const finalizeMessage = (
      messageId: string,
      patch: Partial<ChatConversationMessage>,
    ): void => {
      ctx.updateSessionMessages(conversationId, (currentMessages) =>
        currentMessages.map((currentMessage) =>
          currentMessage.id === messageId
            ? {
                ...currentMessage,
                ...patch,
                failureReason:
                  patch.status === "error" ? patch.failureReason : undefined,
              }
            : currentMessage,
        ),
      );
    };

    // Hook 中止：与主 loop 一致，用错误消息结束本回合。
    const appendHookAbortMessage = (message: string): void => {
      ctx.updateSessionMessages(conversationId, (currentMessages) => [
        ...currentMessages,
        {
          id: createMessageId("assistant"),
          role: "assistant",
          content: `[Hook Abort] ${message}`,
          timestamp: formatMessageTime(),
          status: "error",
        },
      ]);
    };

    // 工具卡片状态更新必须在 setSessions 的 updater 内部基于最新消息
    // 完成：工具串行循环中 sessionsRef.current 尚未随渲染同步，从它读
    // 旧数组整体替换会让后续更新覆盖前面已完成的工具状态。
    const updateAssistantToolCalls = (
      assistantMessageId: string,
      toolCall: ToolCallInfo,
      matchStatus: ToolCallInfo["status"] | ToolCallInfo["status"][],
      patch: (currentToolCall: ToolCallInfo) => ToolCallInfo,
    ): void => {
      ctx.updateSessionMessages(conversationId, (currentMessages) =>
        currentMessages.map((currentMessage) => {
          if (currentMessage.id !== assistantMessageId) {
            return currentMessage;
          }
          return {
            ...currentMessage,
            toolCalls: updateFirstMatchingToolCall(
              currentMessage.toolCalls,
              toolCall,
              matchStatus,
              patch,
            ),
          };
        }),
      );
    };

    // Preserve all unconsumed input in the node's own context on failure.
    const forwardNodePendingQueue = (): void => {
      demotePendingSteering(ctx, conversationId);
      refreshPendingMessages(ctx, conversationId);
    };
    // 节点作为子代理父会话的任务边界：每个节点回合（首条需求、排队消息、
    // 强行发送）开启一个父任务，子代理受理须挂在打开的父任务下。
    const nodeTask: { current?: AgentTaskHistory } = {};
    // 工具 schema 仅在纠错时惰性拉取，节点生命周期内复用。
    const getToolDefinition = createToolDefinitionLookup();

    try {
      // 首条 user 消息：新节点发节点需求 + 前置节点的交接文档（单前驱即
      // 「上一个节点」；多前驱为合并分节文档）；
      // 续跑节点改发继续提示词（原会话已带完整上下文）。
      const prompt = resume?.prompt ?? buildNodePrompt(node, handoffs);
      const promptMessageId = createMessageId("user");
      ctx.updateSessionMessages(conversationId, (currentMessages) => [
        ...currentMessages,
        {
          id: promptMessageId,
          role: "user",
          origin: "internal",
          content: prompt,
          timestamp: formatMessageTime(),
          status: "sent",
        },
      ]);

      // onSessionStart：节点会话开始即触发（不可阻断），记录挂在首条消息上。
      runSessionStartHookGate(hookDeps, {
        messageId: promptMessageId,
        directoryId: dirId,
      });

      // onUserMessage：exit 0 注入 [Hook Context]，exit 1 追加 [Hook Warning]，
      // exit 2+ 或决策拒绝结束节点（decision.action="deny" 只拒绝单次调用）。
      const promptGate = await runUserMessageHookGate(hookDeps, {
        messageId: promptMessageId,
        text: prompt,
      });
      if (promptGate.kind === "abort") {
        appendHookAbortMessage(promptGate.message);
        return {
          conversationId,
          handoff: "",
          failed: true,
          error: promptGate.message,
          tokenCount: 0,
        };
      }
      const hookContent = applyUserMessageHookOutcome(prompt, promptGate).slice(
        prompt.length,
      );

      let lastAppliedSendOptions: ChatInputSendOptions | undefined;
      const runLoop = async (
        requestMessages: {
          role: "user" | "assistant" | "tool";
          content: string;
          origin?: MessageOrigin;
          toolResultsJson?: string;
        }[],
        resumeAfterCompaction = false,
      ): Promise<{ content: string; failed: boolean; error?: string }> => {
        let modelRequestId: string | undefined;
        try {
          if (isNodeCancelled()) {
            if (isNodeForceSendAborted()) {
              return { content: "", failed: false };
            }
            return {
              content: "",
              failed: true,
              error: "Workflow node was interrupted by the user",
            };
          }

          const sessionOptions = ctx.sessionsRefData.current.get(
            conversationId,
          )?.activeSendOptions;
          const requestApiProfile =
            sessionOptions?.apiProfile || effectiveApiProfile;
          const requestModel = sessionOptions?.model || effectiveModel;
          const requestThinkingStrength =
            sessionOptions?.thinkingStrength ?? thinkingStrength;
          const requestResponsesFastMode = sessionOptions
            ? sessionOptions.responsesFastMode
            : responsesFastMode;
          const requestNativeToolsJson =
            sessionOptions?.responsesNativeToolsJson;
          if (sessionOptions && sessionOptions !== lastAppliedSendOptions) {
            lastAppliedSendOptions = sessionOptions;
            void persistConversationModelSelection(conversationId, sessionOptions);
          }

          // 统一自动压缩闸门：节点每一次「确认要发起下一次请求」的入口（首轮、
          // 续跑复用旧会话、内部排队、强行发送、插话续跑）都汇合到本循环，阈值
          // 检查因此不再依赖各调用方自己的续跑判断。携带工具结果的请求与压缩
          // 边界续跑由闸门内部跳过（前者在响应后的检查点、工具执行前压缩）。
          const gateCompaction = await runAutoCompactionGate(ctx, {
            conversationId,
            requestMessages,
            model: requestModel || undefined,
            apiProfile: requestApiProfile || undefined,
            thinkingStrength: requestThinkingStrength,
            responsesFastMode: requestResponsesFastMode,
            resumeAfterCompaction,
          });
          if (gateCompaction) {
            if (isNodeCancelled()) {
              if (isNodeForceSendAborted()) {
                return { content: "", failed: false };
              }
              return {
                content: "",
                failed: true,
                error: "Workflow node was interrupted by the user",
              };
            }
            // 从压缩边界续跑：handoff 占位 + 压缩前任务原文 + 本次待发送消息。
            return runLoop(
              buildCompactionResumeMessages(gateCompaction, requestMessages),
              true,
            );
          }

          if (isNodeCancelled()) {
            return {
              content: "",
              failed: !isNodeForceSendAborted(),
              error: "Workflow node was interrupted by the user",
            };
          }
          resetIterationStreamMetrics(ctx, conversationId);
          const assistantMessageId = createMessageId("assistant");
          ctx.updateSessionMessages(conversationId, (currentMessages) => [
            ...currentMessages,
            {
              id: assistantMessageId,
              role: "assistant",
              content: "",
              timestamp: formatMessageTime(),
              status: "sending",
              model: requestModel || undefined,
            },
          ]);

          let response: Awaited<
            ReturnType<typeof window.snow.createResponseStream>
          >;
          const chunkHandler = createStreamChunkHandler(
            ctx,
            conversationId,
            assistantMessageId,
            isNodeCancelled,
          );
          try {
            response = await window.snow.createResponseStream(
              {
                // 增量消息：Rust 端按 conversationId 重建上下文并只持久化本批新消息。
                messages: requestMessages,
                conversationId,
                checkpointId: activeCheckpointId,
                directoryId: dirId || undefined,
                apiProfile: requestApiProfile || undefined,
                model: requestModel || undefined,
                thinkingStrength: requestThinkingStrength,
                responsesFastMode: requestResponsesFastMode,
                responsesNativeToolsJson: requestNativeToolsJson ?? undefined,
                goalMode: false,
                worktreeMode: nodeWorktreeMode,
                workflowMode: false,
                resumeAfterCompaction,
              },
              chunkHandler,
              (streamId) => {
                modelRequestId = streamId;
                createStreamIdHandler(
                  ctx,
                  conversationId,
                  isNodeCancelled,
                )(streamId);
              },
            );
          } catch {
            chunkHandler.flush();
            const cancelled = isNodeCancelled();
            finalizeMessage(assistantMessageId, {
              status: cancelled ? "sent" : "error",
              failureReason: undefined,
              htmlPreviewEligible: false,
              toolCalls: undefined,
              isRetrying: false,
            });
            return {
              content: "",
              failed: !isNodeForceSendAborted(),
              error: cancelled
                ? "Workflow node was interrupted by the user"
                : modelFailureReason(),
            };
          }
          chunkHandler.flush();

          // 与主会话一致：store_chat_exchange 已把本批 user 消息持久化并返回
          // DB snowflake id，这里把前端临时 id 替换为 DB id，让 DOM 的
          // data-message-id 与 DB 一致（UserMessageRail 的可见性高亮与点击
          // 跳转都按 DB id 在 DOM 中定位消息）。
          if (
            response.persistedUserMessageIds &&
            response.persistedUserMessageIds.length > 0
          ) {
            remapPersistedUserMessageIds(
              ctx,
              conversationId,
              response.persistedUserMessageIds,
            );
          }
          bindPersistedAssistantRecordId(
            ctx,
            conversationId,
            assistantMessageId,
            response.persistedAssistantMessageId,
          );
          // 节点会话消息已持久化：bump conversationVersion 让 UserMessageRail
          // 重新拉取用户消息列表。节点运行期间没有其它 bump 来源，否则运行中
          // 打开节点会话时 rail 只显示打开时刻的陈旧快照。
          ctx.setConversationVersion((version) => version + 1);

          // 强行发送触发的中止：保留已流式内容软结束当前回合（handleAbort 已把
          // 消息固化为 sent，这里补内容），交给 executeNode 的 force-send 循环继续
          // 新回合。普通中止不在此拦截，维持原有 disposition 语义。
          if (isNodeForceSendAborted()) {
            const currentAssistant = ctx.sessionsRef.current?.[
              conversationId
            ]?.messages.find((message) => message.id === assistantMessageId);
            const partialContent =
              currentAssistant?.content || response.content || "";
            finalizeMessage(assistantMessageId, {
              content: partialContent,
              status: "sent",
              isRetrying: false,
            });
            return { content: partialContent, failed: false };
          }

          if (
            isNodeCancelled() ||
            settleApiCancellation(
              ctx,
              conversationId,
              assistantMessageId,
              response,
            )
          ) {
            finalizeMessage(assistantMessageId, {
              status: "sent",
              isRetrying: false,
              toolCalls: undefined,
              htmlPreviewEligible: false,
            });
            return {
              content: "",
              failed: true,
              error: "Workflow node was interrupted by the user",
            };
          }
          const disposition = resolveResponseDisposition(response);
          ctx.updateSessionMessages(conversationId, (currentMessages) =>
            settleResponseHtmlPreviewEligibility(
              currentMessages,
              assistantMessageId,
              response,
              isNodeCancelled(),
            ),
          );
          if (disposition.kind === "error") {
            ctx.updateSessionMessages(conversationId, (messages) =>
              messages.map((message) =>
                message.id === assistantMessageId
                  ? failedModelMessage(message, response)
                  : message,
              ),
            );
            return {
              content: "",
              failed: true,
              error: modelFailureReason(response.failureReason),
            };
          }
          if (disposition.kind === "incomplete") {
            finalizeMessage(assistantMessageId, {
              content: response.content || "",
              thinking: response.thinking || undefined,
              status: "incomplete",
              incompleteVariant: disposition.variant,
              interruptionReason: disposition.reason,
              recoveryOutcome: disposition.recoveryOutcome,
              responseId: response.id || undefined,
              model: response.model || undefined,
              toolCalls: undefined,
              isRetrying: false,
            });
            return {
              content: "",
              failed: true,
              error: "Node response ended before completion",
            };
          }

          if (response.tokenUsage) {
            tokenCount +=
              response.tokenUsage.inputTokens +
              response.tokenUsage.outputTokens;
            ctx.updateSessionField(
              conversationId,
              "tokenUsage",
              response.tokenUsage,
            );
            accumulateRunTokenUsage(ctx, conversationId, response.tokenUsage);
          }

          const toolCalls = parseToolCalls(response.toolCallsJson);

          // 工具调用必然带来下一轮请求：这里在工具执行之前压缩，压缩交接因此
          // 覆盖不到本轮工具调用（它们被放弃）。其余续跑入口（晚到插话、内部
          // 排队、强行发送）不在这里推断，而是在循环入口由统一闸门检查；节点
          // 自然收尾时不触发，避免唤醒已完成的节点。
          if (toolCalls.length > 0) {
            const compaction = await runAutoCompactionGate(ctx, {
              conversationId,
              requestMessages: [],
              model: requestModel || undefined,
              apiProfile: requestApiProfile || undefined,
              thinkingStrength: requestThinkingStrength,
              responsesFastMode: requestResponsesFastMode,
              tokenUsage: response.tokenUsage,
              pendingToolCalls: true,
              // 固化跨阈值轮次的消息，其工具调用被压缩交接放弃。
              beforeCompaction: () =>
                finalizeMessage(assistantMessageId, {
                  content: response.content || "",
                  thinking: response.thinking || undefined,
                  status: "sent",
                  responseId: response.id || undefined,
                  model: response.model || undefined,
                  isRetrying: false,
                }),
            });

            if (compaction) {
              if (isNodeCancelled()) {
                if (isNodeForceSendAborted()) {
                  return { content: "", failed: false };
                }
                return {
                  content: "",
                  failed: true,
                  error: "Workflow node was interrupted by the user",
                };
              }

              // 从压缩边界续跑：占位 + 压缩前最后的节点任务原文。
              return runLoop(
                buildCompactionResumeMessages(compaction, []),
                true,
              );
            }
          }

          if (toolCalls.length === 0) {
            finalizeMessage(assistantMessageId, {
              content: response.content || "",
              thinking: response.thinking || undefined,
              status: "sent",
              responseId: response.id || undefined,
              model: response.model || undefined,
              isRetrying: false,
            });
            // 响应在中断竞态下正常完成时，也必须按失败返回，
            // 否则 runWorkflow 会误判成功并激活下一个节点。
            if (isNodeCancelled()) {
              if (isNodeForceSendAborted()) {
                return { content: response.content || "", failed: false };
              }
              return {
                content: "",
                failed: true,
                error: "Workflow node was interrupted by the user",
              };
            }
            // Only admitted steering belongs to this run. Ordinary follow-ups
            // start after the complete runLoop returns to executeNode.
            const steering = await consumeNodeSteering();
            if (steering.length) return runLoop(steering);
            return { content: response.content || "", failed: false };
          }

          finalizeMessage(assistantMessageId, {
            content: response.content || "",
            thinking: response.thinking || undefined,
            status: "sent",
            responseId: response.id || undefined,
            model: response.model || undefined,
            toolCalls: toolCalls.map((toolCall) => ({
              ...toolCall,
              status: "pending",
            })),
            isRetrying: false,
          });

          // 工具授权与主 loop 完全一致：全部工具（含只读）都交给
          // requestToolAuthorizations，只读工具由 shouldAutoApprove 放行。
          // toolConfirmation hook 因此在节点内覆盖每一个工具调用，
          // 不再是「只读工具跳过」的部分生效。
          const decisions: ToolAuthorizationDecision[] =
            toolCalls.length > 0
              ? await requestToolAuthorizations(
                  toolCalls,
                  conversationId,
                  dirId,
                )
              : [];
          if (isNodeCancelled()) {
            if (isNodeForceSendAborted()) {
              return { content: "", failed: false };
            }
            return {
              content: "",
              failed: true,
              error: "Workflow node was interrupted by the user",
            };
          }

          const allRejected =
            toolCalls.length > 0 &&
            decisions.every((decision) => decision.status === "rejected");
          const hasContinuableRejection = decisions.some(rejectionKeepsAiFlow);

          const structuredResults: {
            name: string;
            callId: string;
            result: string;
          }[] = [];
          // 工具 Hook 状态：中止结束本回合，警告随工具结果回传模型。
          let hookAborted = false;
          let hookAbortMessage = "";
          const pendingHookWarnings: string[] = [];
          for (let index = 0; index < toolCalls.length; index++) {
            const toolCall = toolCalls[index];
            const decision = decisions[index];
            if (isNodeCancelled()) {
              if (isNodeForceSendAborted()) {
                return { content: "", failed: false };
              }
              return {
                content: "",
                failed: true,
                error: "Workflow node was interrupted by the user",
              };
            }

            // 拒绝结果回传模型，让模型据此调整。
            if (decision.status === "rejected") {
              const rejectResult = JSON.stringify({
                success: false,
                error: "TOOL_EXECUTION_DENIED",
                reason: decision.reason || "User declined tool execution",
              });
              structuredResults.push({
                name: toolCall.name,
                callId: toolCall.callId || "",
                result: rejectResult,
              });
              updateAssistantToolCalls(
                assistantMessageId,
                toolCall,
                "pending",
                (currentToolCall) => ({
                  ...currentToolCall,
                  status: "completed",
                  result: rejectResult,
                }),
              );
              continue;
            }

            updateAssistantToolCalls(
              assistantMessageId,
              toolCall,
              "pending",
              (currentToolCall) => ({
                ...currentToolCall,
                status: "running",
                startedAt: Date.now(),
              }),
            );

            // 交互式工具在节点内不可用：直接拒绝并继续。
            if (
              INTERACTIVE_TOOL_PREFIXES.some((prefix) =>
                toolCall.name.startsWith(prefix),
              )
            ) {
              const blockedResult = JSON.stringify({
                success: false,
                error: `${toolCall.name} is an interactive tool and cannot run inside a WorkFlow node. Execute the step directly and continue without it.`,
              });
              structuredResults.push({
                name: toolCall.name,
                callId: toolCall.callId || "",
                result: blockedResult,
              });
              updateAssistantToolCalls(
                assistantMessageId,
                toolCall,
                "running",
                (currentToolCall) => ({
                  ...currentToolCall,
                  status: "error",
                  result: blockedResult,
                }),
              );
              continue;
            }

            let toolArgs = injectSessionIdIntoToolArgs(
              toolCall.name,
              toolCall.arguments,
              conversationId,
            );
            // 敏感操作确认后签发授权 token（与子代理一致）。
            let sensitiveAuthorizationToken: string | undefined;
            if (
              decision.sensitiveCommandConfirmed === true &&
              decision.sensitiveSubject
            ) {
              try {
                sensitiveAuthorizationToken =
                  await window.snow.issueSensitiveCommandAuthorization(
                    decision.sensitiveSubject,
                  );
              } catch {
                // 签发失败时让工具自然失败
              }
            }

            // beforeToolCall：执行前闸门，与主 loop 一致（YOLO 自动放行也不跳过）。
            let parsedNodeToolArgs: unknown = undefined;
            let hasParsedNodeToolArgs = false;
            let nodeHookDenied = false;
            let nodeHookDenyResult: string | null = null;
            try {
              parsedNodeToolArgs = JSON.parse(toolArgs);
              hasParsedNodeToolArgs = true;
            } catch {
              // 参数不是合法 JSON：与主 loop 一样跳过该 hook
            }
            if (hasParsedNodeToolArgs) {
              const beforeGate = await runToolHookGate(
                hookDeps,
                "beforeToolCall",
                {
                  toolName: toolCall.name,
                  args: parsedNodeToolArgs,
                  conversationId,
                  toolCallId: toolCall.callId || undefined,
                },
                assistantMessageId,
              );
              if (beforeGate.kind === "abort") {
                const denyResult = JSON.stringify({
                  success: false,
                  error: "HOOK_DECISION_REJECTED",
                  message: beforeGate.message,
                });
                updateAssistantToolCalls(
                  assistantMessageId,
                  toolCall,
                  ["pending", "running"],
                  (currentToolCall) => ({
                    ...currentToolCall,
                    status: "error",
                    result: denyResult,
                  }),
                );
                hookAborted = true;
                hookAbortMessage = beforeGate.message;
                break;
              }
              // 单次拒绝：只跳过本次调用，理由按原调用 id 回传模型，节点循环继续。
              if (beforeGate.kind === "deny") {
                nodeHookDenied = true;
                const deniedResult = buildHookDeniedResult(beforeGate.message);
                nodeHookDenyResult = deniedResult;
                updateAssistantToolCalls(
                  assistantMessageId,
                  toolCall,
                  ["pending", "running"],
                  (currentToolCall) => ({
                    ...currentToolCall,
                    status: "error",
                    result: deniedResult,
                  }),
                );
              }
              if (beforeGate.kind === "warn") {
                pendingHookWarnings.push(beforeGate.message);
              }
            }

            let result: string = nodeHookDenyResult ?? "";
            let toolErrored = nodeHookDenied;
            // flow checkpoint 存在时必须同步传工作目录：checkpoint 捕获按
            // (checkpointIds, workDir) 定位，缺 workDir 会让文件工具直接
            // 报错、bash 类工具降级为无快照并刷"缺少工作目录"日志。
            const toolCheckpointIds = [
              ...(flowCheckpointId ? [flowCheckpointId] : []),
              ...(activeCheckpointId ? [activeCheckpointId] : []),
            ];
            const flowCheckpointWorkDir = activeCheckpointId
              ? activeCheckpointWorkDir
              : flowCheckpointId
                ? directoryIdToPath(dirId)
                : undefined;
            // 第三参 projectId 必须传目录 id：工具执行的工作目录上下文。
            // 第四参 checkpointIds 传 flow checkpoint：文件工具 before
            // 阶段把被改文件的原始状态捕获进该 checkpoint（lazy
            // capture），回滚时恢复它即可撤销节点的文件改动。
            // onChunk 把 tool_execution id 记录到工具卡片：会话级联
            // 中止时 killRunningToolExecutions 据此杀掉节点仍在运行
            // 的子进程。纠错重试复用同一执行上下文。
            const runNodeTool = (argsJson: string) =>
              window.snow.callMcpTool(
                toolCall.name,
                argsJson,
                dirId,
                toolCheckpointIds,
                flowCheckpointWorkDir,
                sensitiveAuthorizationToken,
                (chunk) => {
                  if (!chunk.data) {
                    return;
                  }
                  if (
                    chunk.stream === "interactive_session" ||
                    chunk.stream === "tool_execution" ||
                    chunk.stream === "tool_execution_detachable" ||
                    chunk.stream === "tool_phase"
                  ) {
                    updateAssistantToolCalls(
                      assistantMessageId,
                      toolCall,
                      ["pending", "running"],
                      (currentToolCall) => ({
                        ...currentToolCall,
                        interactiveSessionId:
                          chunk.stream === "interactive_session"
                            ? chunk.data
                            : currentToolCall.interactiveSessionId,
                        toolExecutionId:
                          chunk.stream === "tool_execution"
                            ? chunk.data
                            : currentToolCall.toolExecutionId,
                        detachSupported:
                          chunk.stream === "tool_execution_detachable"
                            ? chunk.data === "1"
                            : currentToolCall.detachSupported,
                        executionPhase:
                          chunk.stream === "tool_phase"
                            ? parseToolPhase(chunk.data)
                            : currentToolCall.executionPhase,
                      }),
                    );
                    return;
                  }
                  updateAssistantToolCalls(
                    assistantMessageId,
                    toolCall,
                    ["pending", "running"],
                    (currentToolCall) => ({
                      ...currentToolCall,
                      streamingStdout:
                        chunk.stream === "stdout"
                          ? `${currentToolCall.streamingStdout ?? ""}${chunk.data}`
                          : currentToolCall.streamingStdout,
                      streamingStderr:
                        chunk.stream === "stderr"
                          ? `${currentToolCall.streamingStderr ?? ""}${chunk.data}`
                          : currentToolCall.streamingStderr,
                    }),
                  );
                },
                toolCall.interactionId,
                undefined,
                // 会话溯源：节点内 memory-manage 的保存由 Rust 分发层注入节点会话 ID。
                conversationId,
                modelRequestId,
              );
            if (!nodeHookDenied) {
              try {
                // 子代理工具必须走渲染进程异步运行时：Rust callMcpTool 端
                // 会拒绝并报 "must be executed through the asynchronous
                // Electron interaction bridge"。节点内允许激活子代理（在节点
                // 会话下运行）与 getResult/continue/cancel 管理工具，侧边栏以
                // 节点 → 子代理 树形展示。节点只允许同步子代理：未指定执行方式
                // 时默认 sync，显式 async 由子代理运行时按父会话类型拒绝。
                if (toolCall.name === "sub-agents-continue") {
                  const args = JSON.parse(toolArgs) as Record<string, unknown>;
                  if (args.requestId === undefined) {
                    if (!toolCall.interactionId)
                      throw new Error(
                        "VALIDATION_ERROR: stable workflow tool identity is required",
                      );
                    args.requestId = `continue:${toolCall.interactionId}`;
                    toolArgs = JSON.stringify(args);
                  }
                }
                if (toolCall.name === "sub-agents-activate") {
                  result = await executeSubAgentActivation(
                    toolArgs,
                    conversationId,
                    dirId,
                    toolCall.interactionId,
                    toolCheckpointIds,
                    "sync",
                  );
                } else if (SUB_AGENT_MAIN_TOOL_NAMES.has(toolCall.name)) {
                  result = await executeSubAgentMainTool(
                    toolCall.name,
                    toolArgs,
                    conversationId,
                    toolCheckpointIds,
                    "sync",
                  );
                } else {
                  result = await runNodeTool(toolArgs);
                }
              } catch (error) {
                // 失败结果照常回传模型，由节点 loop 下一轮自行修复。
                toolErrored = true;
                result = JSON.stringify({ error: getErrorMessage(error) });
              }
            }

            // afterToolCall：执行结束即触发（与主 loop 串行路径一致，纠错前），
            // exit 0 的上下文追加到工具结果，exit 1 进入警告，exit 2+ 结束回合。
            if (!nodeHookDenied && hasParsedNodeToolArgs) {
              let parsedNodeToolResult: unknown = undefined;
              let hasParsedNodeToolResult = false;
              try {
                parsedNodeToolResult = JSON.parse(result);
                hasParsedNodeToolResult = true;
              } catch {
                // 结果不是合法 JSON：与主 loop 一样跳过该 hook
              }
              if (hasParsedNodeToolResult) {
                const afterGate = await runToolHookGate(
                  hookDeps,
                  "afterToolCall",
                  {
                    toolName: toolCall.name,
                    args: parsedNodeToolArgs,
                    result: parsedNodeToolResult,
                    conversationId,
                    toolCallId: toolCall.callId || undefined,
                  },
                  assistantMessageId,
                );
                if (afterGate.kind === "abort") {
                  updateAssistantToolCalls(
                    assistantMessageId,
                    toolCall,
                    ["pending", "running"],
                    (currentToolCall) => ({
                      ...currentToolCall,
                      status: toolErrored ? "error" : "completed",
                      result,
                    }),
                  );
                  hookAborted = true;
                  hookAbortMessage = afterGate.message;
                  break;
                }
                if (afterGate.kind === "warn") {
                  pendingHookWarnings.push(afterGate.message);
                } else if (afterGate.kind === "pass" && afterGate.context) {
                  result = `${result}\n\n[Hook Context]\n${afterGate.context}`;
                }
              }
            }

            // 失败调用交给纠错 Agent 修正参数并重新执行（与主会话一致，最多
            // 3 次）。子代理管理工具不经 callMcpTool，不参与纠错。
            let correctionReasoning: string | undefined;
            if (
              !nodeHookDenied &&
              toolCall.name !== "sub-agents-activate" &&
              !SUB_AGENT_MAIN_TOOL_NAMES.has(toolCall.name) &&
              !isNodeCancelled()
            ) {
              const failedResult = result;
              const corrected = await correctFailedToolCall({
                toolCall,
                failedResult,
                apiProfile: requestApiProfile || undefined,
                conversationId,
                responseId: response.id || undefined,
                getToolDefinition,
                // 只读工具与首次执行一致自动放行，其余修正调用重新走授权。
                authorize: async (authorizationCall) => {
                  const [correctionDecision] = await requestToolAuthorizations(
                    [authorizationCall],
                    conversationId,
                    dirId,
                  );
                  return correctionDecision?.status === "approved";
                },
                execute: (argumentsJson) =>
                  runNodeTool(
                    injectSessionIdIntoToolArgs(
                      toolCall.name,
                      argumentsJson,
                      conversationId,
                    ),
                  ),
                onUpdate: (correction) =>
                  updateAssistantToolCalls(
                    assistantMessageId,
                    toolCall,
                    ["pending", "running", "completed", "error"],
                    (currentToolCall) =>
                      applyToolCorrectionToCall(
                        currentToolCall,
                        correction,
                        false,
                        failedResult,
                      ),
                  ),
                isCancelled: isNodeCancelled,
              });
              if (corrected) {
                result = corrected.result;
                toolErrored = false;
                correctionReasoning = corrected.reasoning;
              }
            }

            updateAssistantToolCalls(
              assistantMessageId,
              toolCall,
              "running",
              (currentToolCall) => ({
                ...currentToolCall,
                status: toolErrored ? "error" : "completed",
                result,
              }),
            );
            structuredResults.push({
              name: toolCall.name,
              callId: toolCall.callId || "",
              result:
                correctionReasoning === undefined
                  ? result
                  : appendToolCorrectionNote(result, correctionReasoning),
            });
          }

          // Hook 中止：与主 loop 一致，不再向模型追加工具结果，直接结束本回合。
          if (hookAborted) {
            finalizeMessage(assistantMessageId, {
              content: `[Hook Abort] ${hookAbortMessage}`,
              status: "error",
              isRetrying: false,
            });
            return { content: "", failed: true, error: hookAbortMessage };
          }

          // 工具结果作为 tool 消息进入内存会话（下一轮增量请求持久化它）。
          const toolResultsContent =
            pendingHookWarnings.length > 0
              ? `${formatToolResultsContent(
                  structuredResults,
                )}\n\n[Hook Warnings]\n${pendingHookWarnings.join("\n")}`
              : formatToolResultsContent(structuredResults);
          ctx.updateSessionMessages(conversationId, (currentMessages) => [
            ...currentMessages,
            {
              id: createMessageId("tool"),
              role: "tool",
              content: toolResultsContent,
              timestamp: formatMessageTime(),
              status: "sent",
              toolName: toolCalls.map((tc) => tc.name).join(", "),
            },
          ]);

          if (allRejected && !hasContinuableRejection) {
            return {
              content: "",
              failed: true,
              error: "All tool calls were denied by the user",
            };
          }

          // Complete tool results always continue, even if all steering was
          // withdrawn while awaiting its checkpoint.
          const steering = await consumeNodeSteering();
          const toolRequest = {
            role: "tool" as const,
            content: toolResultsContent,
            toolResultsJson: JSON.stringify(structuredResults),
          };
          return runLoop([toolRequest, ...steering]);
        } finally {
          if (modelRequestId)
            await window.snow.releaseModelRequest(modelRequestId);
        }
      };

      const startTask = (
        messages: WorkflowUserMessage[],
        options?: ChatInputSendOptions,
      ): void => {
        // 新回合取代上一回合的父任务（同步子代理此时均已结算）。
        if (nodeTask.current)
          void finishAgentTask(nodeTask.current, conversationId).catch(
            () => {},
          );
        const task = startAgentTask(conversationId);
        nodeTask.current = task;
        beginSubAgentParentTask(conversationId, task.id);
        const ref = ctx.sessionsRefData.current.get(conversationId);
        if (!ref) return;
        demotePendingSteering(ctx, conversationId);
        ref.runId += 1;
        ref.activeSendOptions = {
          apiProfile: effectiveApiProfile || undefined,
          model: effectiveModel || undefined,
          thinkingStrength,
          responsesFastMode,
          ...ref.activeSendOptions,
          ...options,
        };
        ref.activeTaskMessages = messages;
      };
      const supportsQueuedOptions = (send: ChatInputSendOptions): boolean =>
        (!send.targetSessionKey || send.targetSessionKey === conversationId) &&
        (!send.kind || send.kind === "chat");
      // 原始需求进 activeTaskMessages（与主 loop 一致），Hook 上下文只进请求。
      startTask([{ role: "user", origin: "internal", content: prompt }]);
      let loopResult = await runLoop([
        { role: "user", origin: "internal", content: prompt },
        ...(hookContent
          ? [
              {
                role: "user" as const,
                origin: "internal" as const,
                content: hookContent,
              },
            ]
          : []),
      ]);
      // 强行发送循环：用户在节点运行中点击"立即发送"（sendPendingMessageNow
      // 已把消息暂存到 forceSendMessages 并 handleAbort 中断当前回合）时，在
      // 本节点会话内以新回合继续处理暂存消息（与子代理 runForceSendLoop 同构），
      // 而不是停掉节点、也绝不转交主流程 handleSendMessage。直到没有新的强行
      // 发送为止；节点的最终产出由最后一轮回合决定。
      while (true) {
        if (loopResult.failed) break;
        const forceRef = ctx.sessionsRefData.current.get(conversationId);
        const forceSends = forceRef?.forceSendMessages;
        if (!forceRef) break;
        if (!forceSends || forceSends.length === 0) {
          if (isNodeCancelled()) {
            loopResult = {
              content: "",
              failed: true,
              error: "Workflow node was interrupted by the user",
            };
            break;
          }
          demotePendingSteering(ctx, conversationId);
          const head = ctx.pendingQueueRef.current.get(conversationId)?.[0];
          if (!head) break;
          if (!supportsQueuedOptions(head.options)) {
            const note =
              "Queued message retained in this Workflow node: the requested configuration switch is not supported by this node runtime. Withdraw it or resume with compatible options.";
            ctx.updateSessionMessages(conversationId, (currentMessages) => [
              ...currentMessages,
              {
                id: createMessageId("assistant"),
                role: "assistant",
                content: note,
                timestamp: formatMessageTime(),
                status: "sent",
              },
            ]);
            break;
          }
          const checkpointId = await createPendingCheckpoint();
          const current = ctx.pendingQueueRef.current.get(conversationId)?.[0];
          if (isNodeCancelled() || current !== head) {
            if (checkpointId) deleteCheckpoints([checkpointId]);
            if (isNodeCancelled()) {
              if (isNodeForceSendAborted()) continue;
              loopResult = {
                content: "",
                failed: true,
                error: "Workflow node was interrupted by the user",
              };
              break;
            }
            continue;
          }
          const item = takeNextQueuedMessage(ctx, conversationId);
          if (!item) {
            if (checkpointId) deleteCheckpoints([checkpointId]);
            break;
          }
          const queuedMessage: WorkflowUserMessage = {
            role: "user",
            content: item.text,
            origin: item.options.origin ?? "unknown",
          };
          startTask([queuedMessage], item.options);
          const appended = appendPendingUsers([queuedMessage], checkpointId);
          // startTask already protects the original user instruction.
          forceRef.activeTaskMessages = [queuedMessage];
          // 排队消息等同主 loop 的新一轮发送：同样经过 onUserMessage 闸门。
          const queuedGate = await runUserMessageHookGate(hookDeps, {
            messageId: appended.messageIds[0] ?? "",
            text: item.text,
          });
          if (queuedGate.kind === "abort") {
            appendHookAbortMessage(queuedGate.message);
            loopResult = {
              content: "",
              failed: true,
              error: queuedGate.message,
            };
            break;
          }
          const queuedHookContent = applyUserMessageHookOutcome(
            item.text,
            queuedGate,
          ).slice(item.text.length);
          loopResult = await runLoop([
            queuedMessage,
            ...(queuedHookContent
              ? [
                  {
                    role: "user" as const,
                    origin: "internal" as const,
                    content: queuedHookContent,
                  },
                ]
              : []),
          ]);
          continue;
        }
        forceRef.forceSendMessages = undefined;
        const forceText = forceSends.map((item) => item.text).join("\n\n");
        const forceMessages: WorkflowUserMessage[] = forceSends.map((item) => ({
          role: "user",
          content: item.text,
          origin: item.options.origin ?? "unknown",
        }));
        const forceEntries = forceMessages.map((message) => ({
          ...message,
          id: createMessageId("user"),
          timestamp: formatMessageTime(),
          status: "sent" as const,
        }));
        const forceMessageId = forceEntries[0].id;
        ctx.updateSessionMessages(conversationId, (currentMessages) => [
          ...currentMessages,
          ...forceEntries,
        ]);
        // handleAbort 已复位运行状态：新回合必须恢复 isSending/isAbortRequested/
        // 流式标记（与子代理 runForceSendLoop 一致），中止检查才能正常工作。
        forceRef.isSending = true;
        forceRef.isAbortRequested = false;
        forceRef.forceSendAbort = false;
        ctx.updateSessionField(conversationId, "isStreaming", true);
        resetRunStreamMetrics(ctx, conversationId);
        ctx.updateSessionField(conversationId, "streamStartedAt", Date.now());
        ctx.addStreamingId(conversationId);
        startTask(forceMessages);
        activeCheckpointId = undefined;
        // 强行发送等同主 loop 的新一轮发送：同样经过 onUserMessage 闸门。
        const forceGate = await runUserMessageHookGate(hookDeps, {
          messageId: forceMessageId,
          text: forceText,
        });
        if (forceGate.kind === "abort") {
          appendHookAbortMessage(forceGate.message);
          loopResult = {
            content: "",
            failed: true,
            error: forceGate.message,
          };
          break;
        }
        const forceHookContent = applyUserMessageHookOutcome(
          forceText,
          forceGate,
        ).slice(forceText.length);
        loopResult = await runLoop([
          ...forceMessages,
          ...(forceHookContent
            ? [
                {
                  role: "user" as const,
                  origin: "internal" as const,
                  content: forceHookContent,
                },
              ]
            : []),
        ]);
      }
      return {
        conversationId,
        handoff: loopResult.failed ? "" : extractHandoff(loopResult.content),
        failed: loopResult.failed,
        ...(loopResult.error ? { error: loopResult.error } : {}),
        tokenCount,
      };
    } finally {
      // 节点收尾：无论成败都退出发送状态（会话保持可继续手动对话）。
      const nodeStopReason = isNodeCancelled() ? "aborted" : "completed";
      const nodeSet = activeNodeSessions.get(parentConversationId);
      if (nodeSet) {
        nodeSet.delete(conversationId);
        if (nodeSet.size === 0) {
          activeNodeSessions.delete(parentConversationId);
        }
      }
      const ref = ctx.sessionsRefData.current.get(conversationId);
      if (ref) {
        ref.isSending = false;
        ref.isAbortRequested = false;
        ref.activeSendOptions = undefined;
        ref.activeTaskMessages = undefined;
        // 复位软中断标记：异常退出路径（如授权等待被 handleAbort reject 抛出）
        // 会残留 true，续跑复用本会话时会把真实停止误判为强行发送软中断。
        ref.forceSendAbort = false;
      }
      ctx.updateSessionField(conversationId, "isStreaming", false);
      ctx.updateSessionField(conversationId, "isAborting", false);
      ctx.removeStreamingId(conversationId);
      // 保留节点自己未消费的 queue/强行发送暂存，不转交父会话。
      forwardNodePendingQueue();
      // 关闭节点的子代理父任务：未派生子代理时只在内存收尾，不写库。
      const task = nodeTask.current;
      if (task) {
        void finishAgentTask(task, conversationId).catch(() => {});
        void closeSubAgentParentIfIdle(conversationId, task.id).catch(
          (error: unknown) =>
            reportSubAgentParentError(ctx, conversationId, error),
        );
      }
      // onStop：节点回合结束（不可阻断），与主 loop 收尾语义一致。
      await runStopHookGate(hookDeps, { reason: nodeStopReason });
    }
  };

  return { runWorkflow, resumeWorkflow };
}
