import { advancedOnly, canonical, leaf, targets } from "./profileBindings";
import type { ImageGenAgentControls, ImageGenModelItem } from "./types";
import type { ParamMap, ProfileGraph } from "./workflowProfile";

export const samplingFields = ["sampler_name", "scheduler"] as const;
export type SamplingField = (typeof samplingFields)[number];
export type SamplingDraft = {
  allowed: boolean;
  paths: string[];
  existing?: boolean;
};

/** 任何新应用（包括整渠道复制）均不能自动继承源应用的采样写入授权。 */
export function cloneAppSettings(source: ImageGenModelItem): ImageGenModelItem {
  const cloned = structuredClone(source);
  for (const key of samplingFields) {
    if (cloned.agentControls && grantsSampling(cloned, key)) {
      cloned.agentControls[key].exposure = "locked";
      delete cloned.paramsSchema;
    }
  }
  if (cloned.taskContract?.profile) cloned.taskContract.profile.revision = 1;
  return cloned;
}
export type SamplingChoices = Record<SamplingField, SamplingDraft>;

export function grantsSampling(
  item: ImageGenModelItem | undefined,
  name: SamplingField,
) {
  const exposure = item?.agentControls?.[name]?.exposure;
  return exposure === "advanced" || exposure === "basic";
}

/** 别名不能替代原字段授权，显式关闭的旧映射可原样保留。 */
export function samplingConflict(
  map: ParamMap,
  controls?: ImageGenAgentControls,
) {
  for (const [key, value] of Object.entries(map)) {
    for (const path of targets(value)) {
      if (!advancedOnly(path) && !advancedOnly(key)) continue;
      if (!samplingFields.some((name) => name === key && leaf(path) === name))
        return key;
    }
  }
  return Object.keys(controls ?? {}).find(
    (name) =>
      advancedOnly(name) &&
      !samplingFields.some((k) => k === name) &&
      controls?.[name]?.exposure &&
      controls[name].exposure !== "locked",
  );
}

export function samplingChoices(
  item: ImageGenModelItem,
  map: ParamMap,
  reviewed = item,
): SamplingChoices {
  const choice = (name: SamplingField) => ({
    allowed: grantsSampling(item, name) && grantsSampling(reviewed, name),
    existing: grantsSampling(reviewed, name),
    paths: targets(map[name]),
  });
  return {
    sampler_name: choice("sampler_name"),
    scheduler: choice("scheduler"),
  };
}

/** 未勾选时发现阶段绝不传开放策略；原生仅在明确授权后才返回对应候选。 */
export function samplingDiscovery(choices: SamplingChoices) {
  const enabled = samplingFields.filter((k) => choices[k].allowed);
  return enabled.length
    ? JSON.stringify(
        Object.fromEntries(enabled.map((k) => [k, { exposure: "advanced" }])),
      )
    : undefined;
}

export function samplingCandidates(graph: ProfileGraph, key: SamplingField) {
  return graph.candidates.filter(
    (c) => c.type === "string" && leaf(c.path) === key,
  );
}

/** 只改当前模型副本上的策略，保留约束，不从候选、exposed 或别名推断授权。 */
export function applySampling(
  choices: SamplingChoices,
  graph: ProfileGraph,
  map: ParamMap,
  controls: ImageGenAgentControls,
  copy: boolean,
) {
  const conflict = samplingConflict(map, controls);
  if (conflict !== undefined) return conflict;
  for (const name of samplingFields) {
    const { allowed, paths, existing } = choices[name];
    const exposure = controls[name]?.exposure;
    const wasOpen = exposure === "advanced" || exposure === "basic";
    if (!allowed || (copy && existing)) {
      if (wasOpen) controls[name] = { ...controls[name], exposure: "locked" };
      continue;
    }
    const candidates = samplingCandidates(graph, name);
    const unchanged =
      JSON.stringify(paths) === JSON.stringify(targets(map[name]));
    if (new Set(paths.map(canonical)).size !== paths.length) return name;
    if (
      !paths.length ||
      paths.some(
        (path) =>
          leaf(path) !== name ||
          !candidates.some((c) => canonical(c.path) === canonical(path)),
      )
    ) {
      // 仅为已审核的旧授权兼容不返回采样候选的后端，高级文本不能自证。
      if (existing && wasOpen && unchanged && !copy && !candidates.length)
        continue;
      return name;
    }
    if (!unchanged) map[name] = paths.length === 1 ? paths[0] : paths;
    if (!wasOpen || !existing)
      controls[name] = { ...controls[name], exposure: "advanced" };
  }
}
