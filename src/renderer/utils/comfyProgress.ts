import type { TranslateOptions } from "../i18n";

const phases = [
  "preparing",
  "waiting",
  "submitting",
  "pending",
  "queued",
  "running",
  "sampling",
  "downloading",
  "saving",
] as const;

export type ComfyProgress = {
  taskId: string;
  index: number;
  total: number;
  phase: (typeof phases)[number];
  queued?: number;
  running?: number;
  value?: number;
  max?: number;
  timeoutSecs?: number;
};

const count = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/** 只提取展示字段，不保留原始事件或把它当作工具回执。 */
export function parseComfyProgress(event: unknown): ComfyProgress | undefined {
  if (!event || typeof event !== "object" || Array.isArray(event)) return;
  const {
    type,
    taskId,
    index,
    total,
    phase,
    queued,
    running,
    value,
    max,
    timeoutSecs,
  } = event as Record<string, unknown>;
  if (
    type !== "comfy_progress" ||
    typeof taskId !== "string" ||
    !taskId.trim() ||
    !count(index) ||
    !count(total) ||
    index >= total ||
    !phases.some((p) => p === phase)
  )
    return;
  const progress: ComfyProgress = {
    taskId,
    index,
    total,
    phase: phase as ComfyProgress["phase"],
  };
  if (count(queued)) progress.queued = queued;
  if (count(running)) progress.running = running;
  if (count(timeoutSecs) && timeoutSecs > 0) progress.timeoutSecs = timeoutSecs;
  if (phase === "sampling") {
    if (!count(value) || !count(max) || max === 0 || value > max) return;
    progress.value = value;
    progress.max = max;
  }
  return progress;
}

/** 同一次调用内请求串行。节点可以重新计步，查询也可能暂时退回 pending。 */
export function advanceComfyProgress(
  previous: ComfyProgress | undefined,
  next: ComfyProgress,
): ComfyProgress {
  if (!previous) return next;
  if (
    previous.taskId !== next.taskId ||
    previous.total !== next.total ||
    previous.index > next.index
  )
    return previous;
  if (previous.index < next.index) return next;
  if (
    previous.phase === "saving" ||
    (previous.phase === "downloading" &&
      next.phase !== "saving" &&
      next.phase !== "downloading")
  )
    return previous;
  return next;
}

export function comfyProgressText(
  p: ComfyProgress,
  t: (key: string, options?: TranslateOptions) => string,
) {
  const key = "toolCall.imagegen.comfy.";
  const phase =
    t(key + p.phase) + (p.value !== undefined ? ` ${p.value}/${p.max}` : "");
  const request =
    p.total > 1
      ? t(key + "request", { values: { index: p.index + 1, total: p.total } })
      : "";
  const label = [request, phase].filter(Boolean).join(" · ");
  const detail = [
    p.queued !== undefined &&
      t(key + "engineQueued", { values: { count: p.queued } }),
    p.running !== undefined &&
      t(key + "engineRunning", { values: { count: p.running } }),
    p.timeoutSecs !== undefined &&
      t(key + "timeout", { values: { seconds: p.timeoutSecs } }),
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    phase,
    label,
    detail,
    full: [label, detail].filter(Boolean).join(" · "),
  };
}
