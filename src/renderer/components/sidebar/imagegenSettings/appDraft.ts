import type { ImageGenChannelValue, ImageGenModelItem } from "./types";
import { COMFY_PLACEHOLDER_MODEL_ID } from "./constants";
import { normalizeModelList, resolvePrimaryIndex } from "./panelLogic";

/** 解析成功后仍是临时项，只有预设通过实时复核才入列表。 */
export function insertApp(
  channel: ImageGenChannelValue,
  next: ImageGenModelItem,
) {
  const models = normalizeModelList(channel).slice();
  const route = next.model.trim().toLowerCase();
  if (
    channel.provider !== "comfyui" ||
    !route ||
    !next.id.trim() ||
    models.some(
      (m) => m.id === next.id || m.model.trim().toLowerCase() === route,
    )
  )
    return null;
  const vacant = models.findIndex(
    (m) =>
      !m.workflow?.trim() &&
      !channel.workflow?.trim() &&
      !m.taskContract &&
      !m.agentControls &&
      !m.paramMap?.trim() &&
      (!m.model.trim() || m.model === COMFY_PLACEHOLDER_MODEL_ID),
  );
  const index = vacant < 0 ? models.length : vacant;
  models[index] = next;
  const primary = resolvePrimaryIndex(models, channel.model);
  const model = models[primary].model;
  return {
    index,
    channel: {
      ...channel,
      models,
      model,
      ...(primary === index ? { paramsSchema: next.paramsSchema } : {}),
    },
  };
}

/** 依据确认时钉住的内部 ID 删除，禁止过期请求删除相邻项或最后一项。 */
export function removeApp(
  channel: ImageGenChannelValue,
  id: string,
  active: number,
) {
  const list = normalizeModelList(channel);
  const index = list.findIndex((m) => m.id === id);
  if (
    !id ||
    index < 0 ||
    list.length <= 1 ||
    list.some((m, i) => i !== index && m.id === id)
  )
    return null;
  const models = list.filter((_, i) => i !== index);
  const keepPrimary = index !== resolvePrimaryIndex(list, channel.model);
  const primary =
    models[resolvePrimaryIndex(models, keepPrimary ? channel.model : "")];
  const next = { ...channel, models };
  if (!keepPrimary) {
    next.model = primary.enabled === false ? "" : primary.model;
    if (channel.provider !== "comfyui")
      for (const key of [
        "defaultSize",
        "defaultQuality",
        "supportedRatios",
        "supportedResolutions",
        "supportedThinking",
        "supportedQualities",
        "customPrompt",
      ] as const) {
        const value = primary[key]?.trim();
        if (value) next[key] = value;
      }
    if (channel.provider === "comfyui")
      next.paramsSchema = primary.paramsSchema;
  }
  return {
    channel: next,
    index:
      active === index
        ? Math.min(index, models.length - 1)
        : active > index
          ? active - 1
          : active,
  };
}
