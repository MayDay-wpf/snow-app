/**
 * 生图重跑通道（重试 / 变体 / 图集逐格重跑共用）。
 *
 * 走 `window.snow.callMcpTool`，强制 `mode: "sync"`：这张卡片只持有本地重跑
 * 状态、不是可续跑的会话批次，异步模式会让流式预览回调挂在一个无人收尾的
 * 后台任务上。带流式 partial_image 回调，让「生成变体」有实时预览。
 *
 * 卡片/格子由调用方闭包定位；预加载层按 streamId 分发 chunk。
 * interactionId 只标识本次主动尝试，不复用会话任务或上一次重跑的幂等键。
 */
import { drawingJson } from "../../../../../shared/drawingJson";
import {
  advanceComfyProgress,
  parseComfyProgress,
  type ComfyProgress,
} from "../../../../utils/comfyProgress";
import type { ToolCallInfo } from "../utils/conversationTypes";
import { isWorkflowHistory, type ImageGenHistory } from "./imagegenHistory";
import {
  canReplaceReference,
  isRecord,
  isWorkflowRequest,
  parseImageGenRequest,
  parseImageGenResult,
  type ParsedImageGenResult,
} from "./imagegenUtils";

export type ImageGenVersionMode = "checked" | "latest";

const routeText = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

/** 展示和发送共用判据。只改本次无损解析的副本，不能回写会话参数。 */
const pinRoute = (
  args: Record<string, unknown>,
  history?: ImageGenHistory,
): boolean => {
  const workflow = isWorkflowHistory(history) || isWorkflowRequest(args);
  const cloud = history?.provider && history.provider !== "comfyui";
  const lock = workflow ? "workflowChannelId" : "retryChannelId";
  // 普通云端成功回执不新增任何约束；失败记录（即使无 status）必须能精确定位。
  if (
    !workflow &&
    !cloud &&
    !history?.failed &&
    !history?.retryRouteUnavailable &&
    !(lock in args)
  )
    return false;
  const provider = routeText(args.provider);
  const explicitId = /^(auto|comfyui|openai|gemini|novelai)$/i.test(provider)
    ? ""
    : provider;
  const channelId =
    routeText(history?.channelId) ||
    (lock in args ? routeText(args[lock]) : explicitId);
  const model = routeText(history?.model) || routeText(args.model);
  if (
    history?.retryRouteUnavailable ||
    !channelId ||
    !model ||
    (workflow && (cloud || "retryChannelId" in args))
  ) {
    throw new Error(
      `Cannot verify the original ${workflow ? "ComfyUI " : ""}channel and model. Start a new request with an explicit channel ID and model.`,
    );
  }
  // 旧记录的 provider 也可能是显示名，交由后端按精确 ID 核对，不能只传 provider。
  args.provider = channelId;
  args[lock] = channelId;
  if (cloud) args.retryProvider = history.provider;
  args.model = model;
  const profileId = routeText(history?.profileId);
  if (workflow && profileId) args.workflowProfileId = profileId;
  return workflow;
};

export type ImageGenRunOptions = {
  workflow: boolean;
  canRun: boolean;
  canVary: boolean;
  canReference: boolean;
};

/** 图集逐调用筛选，不把失败重试混入变体。旧工作流至少要有实际种子。 */
export const imageGenRunOptions = (
  argsJson: string,
  result: ParsedImageGenResult,
): ImageGenRunOptions => {
  const { history } = result;
  const blocked = {
    workflow: isWorkflowHistory(history),
    canRun: false,
    canVary: false,
    canReference: false,
  };
  if (result.type !== "success" && result.type !== "error") return blocked;
  // 没有经过失败回执投影的错误，不能使用成功记录的默认路由。
  if (result.type === "error" && !history?.failed) return blocked;
  try {
    const args = parseImageGenRequest(argsJson);
    blocked.workflow ||= isWorkflowRequest(args);
    const workflow = pinRoute(args, history);
    if (result.type === "error") return { ...blocked, canRun: true };
    const effective = result.effectiveParams;
    const legacySeed =
      effective?.seed !== undefined &&
      !effective.diff?.some(
        (item) =>
          /(?:^|\.)(?:noise_)?seed$/.test(item.name) &&
          item.reason === "locked",
      );
    return {
      workflow,
      canRun: true,
      canVary: !workflow || (history?.canVarySeed ?? legacySeed),
      canReference: canReplaceReference(args, result),
    };
  } catch {
    return blocked;
  }
};

/** 最新版只解除版本约束，不能解除渠道、模型和预设身份约束。 */
export const imageGenRunArgs = (
  argsJson: string,
  history: ImageGenHistory | undefined,
  version: ImageGenVersionMode,
): string => {
  const args = parseImageGenRequest(argsJson);
  pinRoute(args, history);
  if (version === "latest") {
    delete args.workflowHash;
    delete args.executionHash;
    delete args.profileRevision;
  } else {
    if (history?.workflowHash) args.workflowHash = history.workflowHash;
    if (history?.executionHash) args.executionHash = history.executionHash;
    if (history?.profileRevision !== undefined)
      args.profileRevision = history.profileRevision;
  }
  return drawingJson({ ...args, mode: "sync" });
};

/** 保留本地重跑返回的失败路由，独立于仍在展示的上一张成功图片。 */
class ImageGenRunError extends Error {
  readonly history?: ImageGenHistory;
  constructor(message: string, history?: ImageGenHistory) {
    super(message);
    this.history = history;
  }
}

/** 失败不能解除已有的渠道/版本核对，也不能丢掉新回执明确给出的禁止重跑标志。 */
export const imageGenRetryHistory = (
  error: unknown,
  original?: ImageGenHistory,
): ImageGenHistory => {
  const received =
    error instanceof ImageGenRunError ? error.history : undefined;
  return { ...received, ...original, failed: true };
};

/** 保存当前图片及其实际请求。重跑失败不能覆盖图片或丢失下次核对依据。 */
export type ImageGenOutput = {
  argsJson: string;
  parsed: Extract<ParsedImageGenResult, { type: "success" }>;
};

export type ImageGenStreamingImage = NonNullable<
  ToolCallInfo["streamingImages"]
>[number];

/**
 * 同步重跑；拒绝时不自动降级到最新版本。
 *
 * `onStreaming` 每次收到新的 partial_image 都会拿到**累计后的完整列表**
 * （按 index 升序、同 index 覆盖），调用方直接替换状态即可，不需要自己合并。
 */
export const runImageGenCall = async (
  target: { name: string; interactionId?: string },
  argsJson: string,
  history: ImageGenHistory | undefined,
  version: ImageGenVersionMode,
  onStreaming?: (images: ImageGenStreamingImage[]) => void,
  onProgress?: (progress: ComfyProgress) => void,
): Promise<ImageGenOutput> => {
  const request = imageGenRunArgs(argsJson, history, version);
  let progress: ComfyProgress | undefined;

  // 一次点击只生成一次，底层重投同一 IPC 仍携带相同的幂等键。不传原会话/批次。
  const attemptId = `imagegen-rerun-${crypto.randomUUID()}`;
  const previews = new Map<number, ImageGenStreamingImage>();
  let active = true;
  const result = await window.snow
    .callMcpTool(
      target.name,
      request,
      undefined, // projectId
      undefined, // checkpointIds
      undefined, // checkpointWorkDir
      undefined, // sensitiveAuthorizationToken
      (chunk) => {
        if (!active || chunk.stream !== "imagegen") return;
        try {
          const record: unknown = JSON.parse(chunk.data);
          if (!isRecord(record)) return;
          if (record.type === "comfy_progress") {
            const next = parseComfyProgress(record);
            if (next && advanceComfyProgress(progress, next) === next) {
              progress = next;
              onProgress?.(next);
            }
            return;
          }
          if (
            record.type === "completed" ||
            record.type === "failed" ||
            record.type === "cancelled"
          ) {
            active = false;
            return;
          }
          if (
            !onStreaming ||
            record.type !== "partial_image" ||
            typeof record.data !== "string" ||
            typeof record.mimeType !== "string" ||
            typeof record.index !== "number" ||
            !Number.isSafeInteger(record.index) ||
            record.index < 0
          )
            return;
          previews.set(record.index, {
            index: record.index,
            mimeType: record.mimeType,
            data: record.data,
          });
          onStreaming([...previews.values()].sort((a, b) => a.index - b.index));
        } catch {
          // 忽略无法解析的 chunk：流式预览是增强，不是结果来源
        }
      },
      attemptId,
    )
    .finally(() => {
      // 迟到的预览不能落入同一格的下一次重跑。
      active = false;
    });
  const parsed = parseImageGenResult(result);
  if (parsed.type !== "success") {
    throw new ImageGenRunError(
      parsed.type === "error"
        ? parsed.message
        : parsed.type === "raw"
          ? parsed.text.slice(0, 500)
          : parsed.type,
      parsed.history,
    );
  }
  return { argsJson: request, parsed };
};
