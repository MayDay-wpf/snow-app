import { comfyEndpointKey } from "./panelLogic";
import type { ImageGenChannelValue, ImageGenModelItem } from "./types";

export type RevisionContext = {
  baseline: string;
  channel: Partial<ImageGenChannelValue>;
};

export function effectiveCapabilities(
  item: ImageGenModelItem,
  channel?: Partial<ImageGenChannelValue>,
) {
  return (
    [
      "defaultSize",
      "supportedResolutions",
      "supportedRatios",
      "supportedQualities",
      "supportedThinking",
      "defaultQuality",
      "customPrompt",
    ] as const
  ).map((key) => item[key]?.trim() || channel?.[key]?.trim() || "");
}

/** 审核键仍覆盖全部配置；执行版本只比较实际语义，不含展示、版本号和预检快照。 */
export function profileExecutionKey(
  item: ImageGenModelItem,
  channel?: Partial<ImageGenChannelValue>,
) {
  const task = item.taskContract;
  const profile = task?.profile;
  const editable = Object.fromEntries(
    Object.entries(profile?.ui ?? {})
      .filter(([, ui]) => typeof ui?.editable === "boolean")
      .map(([key, ui]) => [key, ui.editable]),
  );
  const controls = Object.fromEntries(
    Object.entries(item.agentControls ?? {}).flatMap(([name, control]) => {
      const policy = { ...control };
      delete policy.description;
      delete policy.recommended;
      return Object.keys(policy).length ? [[name, policy]] : [];
    }),
  );
  const raw = item.paramMap?.trim() || channel?.paramMap?.trim() || "{}";
  let map: unknown = raw;
  try {
    map = JSON.parse(raw);
  } catch {
    // 损坏的旧绑定仍可打开高级编辑器修复，不能当成自动映射。
  }
  return JSON.stringify(
    {
      model: item.model.trim(),
      workflow:
        item.workflow?.trim() || channel?.workflow?.trim() || item.model.trim(),
      endpoint: comfyEndpointKey(channel?.baseUrl),
      capabilities: effectiveCapabilities(item, channel),
      map,
      controls,
      task: {
        ...task,
        taskFamily: task?.taskFamily ?? "image",
        inputs: task?.inputs ?? {},
        profile: {
          ...profile,
          label: undefined,
          revision: undefined,
          ui: editable,
          defaults: profile?.defaults ?? {},
        },
      },
    },
    (_, value) => {
      // 对象键顺序无意义；数组顺序（目标、图片、结构化默认值等）不可丢。
      if (!value || typeof value !== "object" || Array.isArray(value))
        return value;
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, value[key]]),
      );
    },
  );
}
