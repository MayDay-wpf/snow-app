/** 工具调用看门狗：后端迟迟不返回时放弃等待，让主循环继续。 */

import type { BashStreamChunk } from "../../../../../preload";
import type { ToolExecutionPhase } from "../utils/conversationTypes";

export const DEFAULT_BASH_TIMEOUT_MS = 30_000;
/** 后端各阶段自身的超时应先返回，这里只兜底后端完全无响应的情况。 */
export const WATCHDOG_GRACE_MS = 30_000;
/** 发出中止请求后，等待后端回填真实结果的宽限时间。 */
export const WATCHDOG_SETTLE_GRACE_MS = 5_000;
/** 文件 / 检索类工具正常应在秒级完成，超过即视为挂起。 */
const LOCAL_TOOL_WATCHDOG_MS = 120_000;

export class ToolWatchdogTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(
      `Tool execution exceeded ${timeoutMs}ms and was abandoned; the underlying operation may still be running.`,
    );
    this.name = "ToolWatchdogTimeoutError";
  }
}

type BashWatchdogArgs = {
  command: string;
  timeoutMs: number;
  isInteractive: boolean;
};

export const readBashWatchdogArgs = (argsJson: string): BashWatchdogArgs => {
  let args: { command?: unknown; timeout?: unknown; isInteractive?: unknown } =
    {};
  try {
    args = JSON.parse(argsJson) as typeof args;
  } catch {
    // 参数非 JSON：按默认超时处理
  }
  return {
    command: typeof args.command === "string" ? args.command : "",
    timeoutMs:
      typeof args.timeout === "number" && args.timeout > 0
        ? args.timeout
        : DEFAULT_BASH_TIMEOUT_MS,
    isInteractive: args.isInteractive === true,
  };
};

/** 解析后端 `tool_phase` 分片；格式不符时返回 undefined。 */
export const parseToolPhase = (
  data: string,
): ToolExecutionPhase | undefined => {
  try {
    const parsed = JSON.parse(data) as { phase?: unknown; budgetMs?: unknown };
    if (
      (parsed.phase === "preparing" ||
        parsed.phase === "executing" ||
        parsed.phase === "finalizing") &&
      typeof parsed.budgetMs === "number"
    ) {
      return {
        phase: parsed.phase,
        budgetMs: parsed.budgetMs,
        startedAt: Date.now(),
      };
    }
  } catch {
    // 忽略无法解析的分片
  }
  return undefined;
};

/**
 * 返回工具的看门狗时长（毫秒）；undefined 表示不设看门狗。
 * 交互式工具（等待用户）、工作流 / 子代理 / 生图 / 浏览器等长任务不设，
 * 外部 MCP 由后端 timeoutMs 统一约束。
 */
const resolveToolWatchdogMs = (
  toolName: string,
  argsJson: string,
): number | undefined => {
  if (toolName === "bash-terminal-execute") {
    const { timeoutMs, isInteractive } = readBashWatchdogArgs(argsJson);
    return isInteractive ? undefined : timeoutMs + WATCHDOG_GRACE_MS;
  }
  if (
    toolName === "grep-search" ||
    toolName === "grep-find" ||
    toolName.startsWith("filesystem-")
  ) {
    return LOCAL_TOOL_WATCHDOG_MS;
  }
  return undefined;
};

/**
 * 在看门狗保护下执行工具。后端每进入一个新阶段就按该阶段预算重新计时；
 * 到期先中止后端执行并等待真实结果，仍无结果才以 ToolWatchdogTimeoutError 拒绝。
 */
export const runWithToolWatchdog = (
  toolName: string,
  argsJson: string,
  onChunk: (chunk: BashStreamChunk) => void,
  execute: (onChunk: (chunk: BashStreamChunk) => void) => Promise<string>,
): Promise<string> => {
  const watchdogMs = resolveToolWatchdogMs(toolName, argsJson);
  if (watchdogMs === undefined) {
    return execute(onChunk);
  }
  return new Promise<string>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let executionId: string | undefined;
    let settled = false;
    let abandoned = false;

    const abortExecution = (): void => {
      if (executionId) {
        void window.snow
          .abortToolExecution(executionId, "timeout")
          .catch(() => undefined);
      }
    };
    const arm = (durationMs: number): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        abortExecution();
        timer = setTimeout(() => {
          settled = true;
          abandoned = true;
          reject(new ToolWatchdogTimeoutError(durationMs));
        }, WATCHDOG_SETTLE_GRACE_MS);
      }, durationMs);
    };
    const settle = (finish: () => void): void => {
      settled = true;
      clearTimeout(timer);
      finish();
    };

    arm(watchdogMs);
    execute((chunk) => {
      if (chunk.stream === "tool_execution") {
        executionId = chunk.data;
        // 放弃之后才启动的命令不能在后台继续执行。
        if (abandoned) abortExecution();
      } else if (chunk.stream === "tool_phase" && !settled) {
        const phase = parseToolPhase(chunk.data);
        if (phase) arm(phase.budgetMs + WATCHDOG_GRACE_MS);
      }
      onChunk(chunk);
    }).then(
      (result) => settle(() => resolve(result)),
      (error: unknown) => settle(() => reject(error)),
    );
  });
};

/** 后端没有给出结果时的本地 bash 结算，字段与后端结构化结果对齐。 */
export const buildUnsettledBashResult = (params: {
  reason: "user" | "timeout";
  command: string;
  timeoutMs: number;
  interactive: boolean;
  startedAt?: number;
  stdout?: string;
  stderr?: string;
  error?: string;
}): string => {
  const timedOut = params.reason === "timeout";
  return JSON.stringify({
    status: timedOut ? "timed_out" : "cancelled",
    reason: timedOut ? "watchdog_timeout" : "user",
    error:
      params.error ??
      (timedOut
        ? `Command timed out after ${params.timeoutMs}ms: ${params.command}`
        : `Command was stopped by the user: ${params.command}`),
    stdout: params.stdout ?? "",
    stderr: params.stderr ?? "",
    exitCode: null,
    command: params.command,
    interactive: params.interactive,
    elapsedMs: params.startedAt ? Date.now() - params.startedAt : undefined,
    timeoutMs: params.timeoutMs,
    outputComplete: false,
  });
};
