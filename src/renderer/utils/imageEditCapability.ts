import { useEffect, useSyncExternalStore } from "react";
import { IMAGE_GEN_SETTING_CODE } from "../components/sidebar/imagegenSettings/constants";
import { readImageGenSettingsJson } from "../components/sidebar/imagegenSettings/utils";
import {
  collectChannelModelEntries,
  resolveChannelModelCapabilities,
} from "../components/rightPanel/modelCapabilities";

export type ChatModelImageSnapshot = {
  requestMethod: string;
  model: string;
  imageGenerationEnabled: boolean;
};

export type DrawingModelCapabilitySummary = {
  supportsReference: boolean;
  supportsBackground: boolean;
  supportsTransparent: boolean;
  supports8K?: boolean;
};

export type ImageEditCapability = {
  /** 当前对话模型是否具备原生图像生成/编辑能力 */
  canEditWithChatModel: boolean;
  /** 绘图工作台是否配置了支持参考图编辑的模型 */
  canEditWithDrawingModel: boolean;
  /** 是否具备任意 AI 图像编辑能力（控制编辑入口、标注、擦除、评论、调整大小） */
  canAiEdit: boolean;
  /** 是否支持移除背景（透明背景或对话生图模型） */
  supportsRemoveBackground: boolean;
  /** 是否支持 8K 超高分辨率输出（Gemini Nano Banana 2.1 / 3 等） */
  supports8K: boolean;
  /** 无编辑能力时的提示 i18n key */
  reasonKey: string | null;
};

const DIRECT_IMAGE_MODEL_RE =
  /(?:gpt-image|gemini-[^/]*image|nano-banana|dall-e-2)/i;

/**
 * 纯函数：综合「当前对话模型」与「绘图工作台已配置模型」判断图像编辑能力。
 */
export const resolveImageEditCapability = (input: {
  chatModel?: ChatModelImageSnapshot | null;
  drawingModels?: readonly DrawingModelCapabilitySummary[];
}): ImageEditCapability => {
  const chat = input.chatModel;
  const drawingModels = input.drawingModels ?? [];

  const canEditWithChatModel = Boolean(
    chat &&
      ((chat.requestMethod === "responses" && chat.imageGenerationEnabled) ||
        (chat.model.trim() !== "" && DIRECT_IMAGE_MODEL_RE.test(chat.model))),
  );

  const canEditWithDrawingModel = drawingModels.some(
    (item) => item.supportsReference,
  );

  const supportsRemoveBackground =
    canEditWithChatModel ||
    drawingModels.some(
      (item) =>
        item.supportsReference && (item.supportsBackground || item.supportsTransparent),
    );

  const supports8K = drawingModels.some((item) => Boolean(item.supports8K));

  const canAiEdit = canEditWithChatModel || canEditWithDrawingModel;

  return {
    canEditWithChatModel,
    canEditWithDrawingModel,
    canAiEdit,
    supportsRemoveBackground,
    supports8K,
    reasonKey: canAiEdit
      ? null
      : "rightPanel.imageViewer.noEditCapabilityHint",
  };
};

let currentChatModel: ChatModelImageSnapshot | null = null;
let currentDrawingModels: DrawingModelCapabilitySummary[] = [];
let currentCapability: ImageEditCapability = resolveImageEditCapability({});
let drawingLoaded = false;
let drawingLoadingPromise: Promise<void> | null = null;
const listeners = new Set<() => void>();

const recomputeAndNotify = () => {
  const next = resolveImageEditCapability({
    chatModel: currentChatModel,
    drawingModels: currentDrawingModels,
  });
  if (
    next.canEditWithChatModel === currentCapability.canEditWithChatModel &&
    next.canEditWithDrawingModel === currentCapability.canEditWithDrawingModel &&
    next.canAiEdit === currentCapability.canAiEdit &&
    next.supportsRemoveBackground ===
      currentCapability.supportsRemoveBackground &&
    next.reasonKey === currentCapability.reasonKey
  ) {
    return;
  }
  currentCapability = next;
  for (const listener of listeners) {
    listener();
  }
};

export const setChatModelImageCapability = (
  snapshot: ChatModelImageSnapshot | null,
): void => {
  if (
    currentChatModel?.requestMethod === snapshot?.requestMethod &&
    currentChatModel?.model === snapshot?.model &&
    currentChatModel?.imageGenerationEnabled ===
      snapshot?.imageGenerationEnabled
  ) {
    return;
  }
  currentChatModel = snapshot;
  recomputeAndNotify();
};

export const refreshDrawingModelCapabilities = async (): Promise<void> => {
  if (drawingLoadingPromise) {
    return drawingLoadingPromise;
  }
  if (typeof window === "undefined" || !window.snow?.getSystemSettingValue) {
    drawingLoaded = true;
    return;
  }
  drawingLoadingPromise = (async () => {
    try {
      const raw = await window.snow.getSystemSettingValue(
        IMAGE_GEN_SETTING_CODE,
      );
      const settings = readImageGenSettingsJson(raw);
      const usable = settings.channels.filter(
        (channel) => channel.enabled && channel.model.trim() !== "",
      );
      const channelById = new Map(usable.map((ch) => [ch.id, ch]));
      const entries = collectChannelModelEntries(usable);
      currentDrawingModels = entries
        .map((entry): DrawingModelCapabilitySummary | null => {
          const channel = channelById.get(entry.channelId);
          if (!channel) return null;
          const caps = resolveChannelModelCapabilities(
            channel.provider,
            entry.id,
            entry.item,
            channel,
          );
          return {
            supportsReference: caps.supportsReference,
            supportsBackground: caps.supportsBackground,
            supportsTransparent: caps.supportsTransparent,
            supports8K: caps.tiers.includes("8K"),
          };
        })
        .filter((item): item is DrawingModelCapabilitySummary => item !== null);
      drawingLoaded = true;
      recomputeAndNotify();
    } catch {
      drawingLoaded = true;
    } finally {
      drawingLoadingPromise = null;
    }
  })();
  return drawingLoadingPromise;
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const getSnapshot = (): ImageEditCapability => currentCapability;

export const useImageEditCapability = (): ImageEditCapability => {
  useEffect(() => {
    if (!drawingLoaded) {
      void refreshDrawingModelCapabilities();
    }
  }, []);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
};
