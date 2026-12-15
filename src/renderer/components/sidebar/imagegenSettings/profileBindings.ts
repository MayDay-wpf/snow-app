import type { ImageGenModelItem, ImageGenTaskOperation } from "./types";
import type {
  Candidate,
  ParamMap,
  ProfileDraft,
  ProfileGraph,
  ProfileRow,
} from "./workflowProfile";

export const roles = [
  "prompt",
  "negative",
  "seed",
  "width",
  "height",
  "steps",
  "cfg",
] as const;
export type Role = (typeof roles)[number];
export const stage = (name: string) => name === "steps" || name === "cfg";
export const needsPrompt = (op?: ImageGenTaskOperation) =>
  op !== "upscale" && op !== "process";
export const leaf = (path: string) => path.slice(path.lastIndexOf(".") + 1);
export const canonical = (path: string) =>
  path
    .trim()
    .replace(/^([^.]+)\.inputs\./i, "$1.")
    .toLowerCase();
export const targets = (value?: string | string[]) =>
  (Array.isArray(value) ? value : [value ?? ""])
    .map((v) => v.trim())
    .filter(Boolean);
export const advancedOnly = (path: string) =>
  /^(sampler|samplername|scheduler)$/i.test(
    leaf(path).trim().replace(/[_-]/g, ""),
  );
export const specialRole = (path: string) =>
  /^(prompt|negative|negativeprompt|negative_prompt|seed|noise_seed|width|height|image\d*)$/i.test(
    leaf(path),
  );
export function acceptsRole(role: string, c: Candidate) {
  if (
    advancedOnly(c.path) ||
    (role !== "seed" && /^(noise_)?seed$/i.test(leaf(c.path)))
  )
    return false;
  if (role === "prompt" || role === "negative") return c.type === "string";
  return c.type === "integer" || (role === "cfg" && c.type === "number");
}

type Binding = {
  name: string;
  mapsTo: string[];
  workbenchEditable?: boolean;
  agentWritable?: boolean;
  exposed?: boolean;
  exposure?: string;
  role?: string;
  valueType?: string;
  templateValue?: unknown;
  presetValue?: unknown;
  effectiveDefault?: unknown;
  defaultSource?: string;
  resolvedFrom?: string;
  schema?: { default?: unknown };
};
/** 只从原生契约中读语义；候选仅决定可选路径。 */
export function bindings(raw?: string): Binding[] {
  try {
    const data = JSON.parse(raw || "{}");
    return Array.isArray(data?.inputs)
      ? data.inputs.filter(
          (i: Binding) =>
            typeof i?.name === "string" &&
            Array.isArray(i.mapsTo) &&
            i.mapsTo.every((path) => typeof path === "string"),
        )
      : [];
  } catch {
    return [];
  }
}
export function automaticMap(graph: ProfileGraph): ParamMap {
  return Object.fromEntries(
    bindings(graph.contractJson).map((i) => [i.name, targets(i.mapsTo)]),
  );
}
export function standardRows(
  item: ImageGenModelItem,
  map: ParamMap,
): ProfileRow[] {
  return roles.map((name) => {
    const v = map[name];
    const p = item.taskContract?.profile;
    const value = p?.defaults?.[name];
    return {
      name,
      path: typeof v === "string" ? v : "",
      multiple: Array.isArray(v) ? [...v] : v === "" ? [] : undefined,
      exposure: item.agentControls?.[name]?.exposure ?? "",
      ui: { ...p?.ui[name] },
      value: value === undefined ? "" : String(value),
    };
  });
}
export function rolePaths(row: ProfileRow, automatic: ParamMap) {
  return targets(row.multiple ?? (row.path || automatic[row.name]));
}
export function protectedPaths(...maps: ParamMap[]) {
  const paths = new Set<string>();
  for (const map of maps)
    for (const [name, v] of Object.entries(map)) {
      if (specialRole(name) || advancedOnly(name))
        for (const path of targets(v)) paths.add(canonical(path));
    }
  return paths;
}
export const recommendsAngle = (graph: ProfileGraph) =>
  graph.candidates.some((c) => /^TextEncodeQwen/i.test(c.nodeType));

/** 每次按输出重新计算；手动确认的角色按物理路径复用，不跨分支挪用。 */
export function scopeProfile(
  form: ProfileDraft,
  graph: ProfileGraph,
  map: ParamMap,
): ProfileDraft {
  const images = graph.candidates.filter((c) => c.type === "image");
  const paths = new Set(images.map((c) => c.path));
  const auto = { ...automaticMap(graph), ...map };
  const slots = Object.keys(auto)
    .filter((k) => /^image(?:[2-9]|[1-9]\d+)?$/.test(k))
    .sort((a, b) => Number(a.slice(5) || 1) - Number(b.slice(5) || 1));
  const byPath = new Map(images.map((c) => [canonical(c.path), c.path]));
  const suggested = slots
    .flatMap((name) => targets(auto[name]))
    .flatMap((path) => byPath.get(canonical(path)) ?? []);
  // 上一轮可见的槽用当前草稿整体替换（含删除和重排），其余槽留在原位。
  // 旧版只有 role 的输入仅在首次定位时按槽位补路径，之后不再按下标移植。
  const current = form.references.flatMap((ref, index) => {
    const nodePath = ref.nodePath || (!form.referenceScope && suggested[index]);
    return nodePath ? [{ ...ref, nodePath }] : [];
  });
  const history = form.referenceScope;
  const visible = new Set(history?.visible);
  const ordered: typeof current = [];
  let cursor = 0;
  for (const ref of history?.ordered ?? []) {
    if (visible.has(ref.nodePath)) {
      if (cursor < current.length) ordered.push(current[cursor++]);
    } else if (!current.some((r) => r.nodePath === ref.nodePath)) {
      ordered.push(ref);
    }
  }
  ordered.push(...current.slice(cursor));
  const references = ordered.filter((r) => paths.has(r.nodePath));
  for (const nodePath of suggested) {
    if (references.some((r) => r.nodePath === nodePath)) continue;
    const ref = { nodePath, role: references.length ? "reference" : "base" };
    references.push(ref);
    ordered.push(ref);
  }
  const operation = form.autoOperation
    ? images.length
      ? graph.recommendedOperation === "process"
        ? "process"
        : "edit"
      : "t2i"
    : form.operation;
  return {
    ...form,
    operation,
    references,
    referenceScope: { visible: [...paths], ordered },
  };
}

/** 最终复核不能仅凭候选、旧快照或原始控件声明判定主提示词已绑定。 */
export function missingPrompt(
  item: ImageGenModelItem,
  graph: ProfileGraph,
  map: ParamMap,
) {
  if (!needsPrompt(item.taskContract?.operation)) return false;
  const prompt = bindings(graph.contractJson).filter(
    (i) => i.name === "prompt",
  );
  const paths = targets(prompt[0]?.mapsTo);
  return (
    prompt.length !== 1 ||
    (prompt[0].workbenchEditable === false &&
      prompt[0].agentWritable === false) ||
    !paths.length ||
    paths.some(
      (p) =>
        !graph.candidates.some(
          (c) => canonical(c.path) === canonical(p) && acceptsRole("prompt", c),
        ),
    ) ||
    targets(map.prompt).some(
      (p) => !paths.some((target) => canonical(target) === canonical(p)),
    )
  );
}
