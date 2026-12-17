import {
  acceptsRole,
  advancedOnly,
  automaticMap,
  canonical,
  leaf,
  needsPrompt,
  protectedPaths,
  roles,
  rolePaths,
  scopeProfile,
  stage,
  standardRows,
  targets,
} from "./profileBindings";
import {
  applySampling,
  cloneAppSettings,
  samplingChoices,
  type SamplingChoices,
} from "./profileSampling";
import { comfyModelIdFromWorkflow } from "./panelLogic";
import { safeNumbers, treeValue, type ValueTree } from "./profileValues";
import {
  effectiveCapabilities,
  profileExecutionKey,
  type RevisionContext,
} from "./profileRevision";
import type {
  ImageGenChannelValue,
  ImageGenAgentControls,
  ImageGenModelItem,
  ImageGenTaskContract,
  ImageGenTaskOperation,
} from "./types";

type Profile = NonNullable<ImageGenTaskContract["profile"]>;
type Ui = Profile["ui"][string];
export type ParamMap = Record<string, string | string[]>;
const kinds = [
  "integer",
  "number",
  "string",
  "boolean",
  "object",
  "array",
  "image",
] as const;
export type Candidate = {
  path: string;
  nodeType: string;
  type: (typeof kinds)[number];
};
export type ProfileGraph = {
  workflowHash: string;
  recommendedOperation?: ImageGenTaskOperation;
  candidates: Candidate[];
  outputNodes: { id: string; nodeType: string }[];
  executionPlan?: {
    activeNodeCount: number;
    totalNodeCount: number;
    outputNodeIds: string[];
  };
  contractJson?: string;
  readiness?: unknown;
};
export type ProfileRow = {
  original?: string;
  multiple?: string[];
  name: string;
  path: string;
  exposure: "advanced" | "locked" | "basic" | "";
  ui: Ui;
  value: string;
  /** 只存编辑中的树；原有 JSON 未编辑时走原文校验，继承与空容器不同。 */
  tree?: ValueTree;
  /** 文本框留空通常表示继承；显式空串是独立的默认值。 */
  explicitEmpty?: boolean;
};
export type ProfileDraft = {
  label: string;
  operation: ImageGenTaskOperation;
  standard: ProfileRow[];
  sampling: SamplingChoices;
  autoOperation: boolean;
  imageSyntax?: Profile["imageSyntax"];
  rows: ProfileRow[];
  references: { role: string; nodePath?: string }[];
  /** 仅弹窗内保存被输出范围暂时遮住的角色；构建契约只读 references。 */
  referenceScope?: {
    visible: string[];
    ordered: { role: string; nodePath: string }[];
  };
  outputs: string[];
};
export type ProfileError =
  | "missingPrompt"
  | "imageHint"
  | "invalidJson"
  | "graphError"
  | "version"
  | "samplingError"
  | "rebindLocked"
  | "invalidName"
  | "invalidPath"
  | "invalidDefault"
  | "invalidKey"
  | "largeValue"
  | "unsafeNumber"
  | "invalidReference"
  | "invalidOutput"
  | "invalidLabel"
  | "invalidStep"
  | "denied";
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && !!v.trim();
const slot = /^image(?:[2-9]|[1-9]\d+)?$/;
const imageKey = (i: number) => (i ? `image${i + 1}` : "image");

/** 图元数据是选择范围，不是策略。旧版 describe 没返回哈希时不允许创建预设。 */
export function readProfileGraph(raw: string): ProfileGraph | null {
  try {
    const value = JSON.parse(raw);
    if (
      !record(value) ||
      !text(value.workflowHash) ||
      !Array.isArray(value.candidates) ||
      !Array.isArray(value.outputNodes)
    )
      return null;
    if (
      !value.candidates.every(
        (c) =>
          record(c) &&
          text(c.path) &&
          c.path.includes(".") &&
          text(c.nodeType) &&
          kinds.some((k) => k === c.type),
      ) ||
      !value.outputNodes.every(
        (n) => record(n) && text(n.id) && text(n.nodeType),
      )
    )
      return null;
    // 计划是只读增强；旧原生、部分字段或无效计数不会破坏整个编辑器。
    const plan = value.executionPlan;
    if (
      !record(plan) ||
      typeof plan.activeNodeCount !== "number" ||
      typeof plan.totalNodeCount !== "number" ||
      !Number.isSafeInteger(plan.activeNodeCount) ||
      !Number.isSafeInteger(plan.totalNodeCount) ||
      plan.activeNodeCount < 0 ||
      plan.activeNodeCount > plan.totalNodeCount ||
      !Array.isArray(plan.outputNodeIds) ||
      !plan.outputNodeIds.every(text)
    )
      delete value.executionPlan;
    return value as ProfileGraph;
  } catch {
    return null;
  }
}

export function readParamMap(raw?: string): ParamMap | null {
  try {
    const map: unknown = JSON.parse(raw?.trim() || "{}");
    return record(map) &&
      Object.values(map).every(
        (v) =>
          typeof v === "string" ||
          (Array.isArray(v) && v.every((s) => typeof s === "string")),
      )
      ? (map as ParamMap)
      : null;
  } catch {
    return null;
  }
}

/** 与原生 reserved keys 和单独写入的内置参数隔离；禁止以点号键或别名绕过。 */
const reserved = new Set(
  "model prompt n size quality response_format images stream partial_images output_format outputformat output_compression outputcompression background moderation seed noise_seed input_fidelity inputfidelity aspect_ratio resolution style width height negative negativeprompt negative_prompt steps cfg layout params mask provider workflowhash executionhash profilerevision".split(
    " ",
  ),
);

const custom = (name: string) =>
  /^[a-zA-Z][a-zA-Z0-9_]*$/.test(name) &&
  !reserved.has(name.toLowerCase()) &&
  !/^image\d*$/i.test(name) &&
  !Object.hasOwn(Object.prototype, name) &&
  name !== "prototype";
export const isSpecial = (path: string) =>
  advancedOnly(path) ||
  (reserved.has(leaf(path).toLowerCase()) && !stage(leaf(path))) ||
  /^image\d*$/i.test(leaf(path));
export function acceptsDefault(
  name: string,
  path: string,
  exposure: string,
  editable?: boolean,
) {
  return (
    (custom(name) || stage(name)) &&
    !advancedOnly(name) &&
    !isSpecial(path) &&
    (exposure === "advanced" || editable === true || (stage(name) && !exposure))
  );
}

export function validProfileShape(task?: ImageGenTaskContract): boolean {
  const p = task?.profile;
  if (!safeNumbers(task)) return false;
  const ids = task?.outputs?.nodeIds;
  if (ids !== undefined && (!Array.isArray(ids) || !ids.every(text)))
    return false;
  return (
    p === undefined ||
    (record(p) &&
      text(p.label) &&
      Number.isSafeInteger(p.revision) &&
      p.revision > 0 &&
      text(p.workflowHash) &&
      (p.imageSyntax === undefined ||
        ["none", "angle", "bracket"].includes(p.imageSyntax)) &&
      record(p.ui) &&
      Object.values(p.ui).every(
        (u) =>
          record(u) &&
          [u.label, u.group, u.widget].every(
            (v) => v === undefined || typeof v === "string",
          ) &&
          (u.editable === undefined || typeof u.editable === "boolean") &&
          (u.hidden === undefined || typeof u.hidden === "boolean") &&
          (u.step === undefined || (Number.isFinite(u.step) && u.step > 0)),
      ) &&
      (p.defaults === undefined || record(p.defaults)))
  );
}

/** 复制显式固定当前有效工作流，不能让新路由变成老配置的隐式工作流名。 */
export function copyProfileItem(
  source: ImageGenModelItem,
  models: ImageGenModelItem[],
  workflow: string,
  id: string,
  label: string,
  directory: readonly string[] = [],
): ImageGenModelItem {
  const used = new Set(models.map((m) => m.model.trim().toLowerCase()));
  for (const route of directory) {
    used.add(route.trim().toLowerCase());
    used.add(
      comfyModelIdFromWorkflow(route.replaceAll("\\", "/")).toLowerCase(),
    );
  }
  let index = 2;
  const base = source.model.trim();
  while (used.has(`${base}-${index}`.toLowerCase())) index++;
  return {
    ...cloneAppSettings(source),
    id,
    model: `${base}-${index}`,
    name: label,
    workflow,
  };
}

/** 只比较影响契约的字段。只读预检更新 paramsSchema 不算编辑。 */
export function profileKey(
  item: ImageGenModelItem,
  workflow: string,
  paramMap: string,
  endpoint: string,
  channel?: Partial<ImageGenChannelValue>,
) {
  return JSON.stringify([
    effectiveCapabilities(item, channel),
    item.id,
    item.model,
    endpoint,
    workflow,
    paramMap,
    item.agentControls,
    item.taskContract,
  ]);
}

export function startProfile(
  item: ImageGenModelItem,
  map: ParamMap,
  graph?: ProfileGraph,
): ProfileDraft {
  const task = item.taskContract;
  const p = task?.profile;
  const rows: ProfileRow[] = [];
  for (const [name, path] of Object.entries(map)) {
    // 多目标、显式关闭和内置语义留给高级编辑器，不能降成单目标。
    if (
      !custom(name) ||
      typeof path !== "string" ||
      !path.trim() ||
      advancedOnly(name) ||
      isSpecial(path)
    )
      continue;
    const value = p?.defaults?.[name];
    rows.push({
      original: name,
      name,
      path: path.trim(),
      exposure: item.agentControls?.[name]?.exposure ?? "",
      ui: { ...p?.ui[name] },
      explicitEmpty: value === "",
      value:
        value === undefined
          ? ""
          : typeof value === "object"
            ? JSON.stringify(value)
            : String(value),
    });
  }
  const references = Object.entries(task?.inputs ?? {})
    .filter(([key]) => slot.test(key))
    .sort(([a], [b]) => Number(a.slice(5) || 1) - Number(b.slice(5) || 1))
    .map(([, v]) => ({ ...v }));
  const form: ProfileDraft = {
    standard: standardRows(item, map),
    sampling: samplingChoices(item, map),
    autoOperation: !task?.operation,
    imageSyntax: p ? p.imageSyntax : "none",
    label: p?.label || item.name?.trim() || item.model,
    operation: task?.operation ?? (references.length ? "edit" : "t2i"),
    rows,
    references,
    outputs: [...(task?.outputs?.nodeIds ?? [])],
  };
  return graph ? scopeProfile(form, graph, map) : form;
}

/** 节点候选不代表可写。应用默认值前再次检查原生最终契约（包含 policy 与节点边界的交集）。 */
export function rejectedDefault(
  item: ImageGenModelItem,
  contractJson?: string,
): string | undefined {
  const entries = Object.entries(item.taskContract?.profile?.defaults ?? {});
  if (!entries.length) return;
  try {
    const { inputs } = JSON.parse(contractJson || "{}");
    const map = readParamMap(item.paramMap);
    for (const [name, value] of entries) {
      const input =
        Array.isArray(inputs) && inputs.find((i) => i?.name === name);
      const schema = input?.schema;
      if (
        !input ||
        !safeNumbers(value) ||
        !(
          input.workbenchEditable === true ||
          (input.exposed !== false &&
            input.exposure !== "locked" &&
            (input.agentWritable === true ||
              (input.agentWritable === undefined &&
                input.exposed === true &&
                input.exposure === "advanced")))
        ) ||
        !Array.isArray(input.mapsTo) ||
        !input.mapsTo.length ||
        targets(map?.[name]).some(
          (path) =>
            !input.mapsTo.some((p: string) => canonical(p) === canonical(path)),
        ) ||
        (Array.isArray(schema?.enum) && !schema.enum.includes(value)) ||
        (typeof value === "number" &&
          (value < schema?.minimum || value > schema?.maximum))
      )
        return name;
    }
  } catch {
    return entries[0][0];
  }
}

function readDefault(value: string, type: Candidate["type"]): unknown {
  if (type === "string") return value;
  if (type === "boolean")
    return value === "true" ? true : value === "false" ? false : undefined;
  if (type === "integer" || type === "number") {
    const n = Number(value);
    if (
      value.trim() &&
      Number.isFinite(n) &&
      (type !== "integer" || Number.isSafeInteger(n))
    )
      return n;
  }
  if (type === "array" || type === "object") {
    try {
      const data: unknown = JSON.parse(value);
      if (type === "array" ? Array.isArray(data) : record(data)) return data;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function validValue(
  value: unknown,
  c: Candidate,
  control: ImageGenAgentControls[string],
) {
  if (
    typeof value === "number" &&
    (value < (control.min ?? -Infinity) || value > (control.max ?? Infinity))
  )
    return false;
  if (
    control.options &&
    (typeof value !== "string" || !control.options.includes(value))
  )
    return false;
  if (c.type === "integer") return Number.isSafeInteger(value);
  if (c.type === "array") return Array.isArray(value);
  if (c.type === "object") return record(value);
  return c.type !== "image" && typeof value === c.type;
}

/** 只撤销本项的 exposure 覆盖，不改动 options、范围及未知扩展字段。 */
function setExposure(
  controls: ImageGenAgentControls,
  name: string,
  exposure: ProfileRow["exposure"],
) {
  const previous = controls[name];
  if (exposure === "basic" && previous?.exposure !== "basic") return false;
  if (exposure) controls[name] = { ...previous, exposure };
  else if (previous?.exposure !== undefined) {
    const inherited = { ...previous };
    delete inherited.exposure;
    if (Object.keys(inherited).length) controls[name] = inherited;
    else delete controls[name];
  }
  return true;
}

/** 同一校验用于预览和提交。保留未知字段及继承映射；确认只对眼前这一版图有效。 */
export function buildProfile(
  item: ImageGenModelItem,
  map: ParamMap,
  form: ProfileDraft,
  graph: ProfileGraph,
  previous: Profile | undefined,
  confirmedHash: string,
  copy = false,
  revisionContext?: RevisionContext,
): { error: ProfileError; detail?: string } | { item: ImageGenModelItem } {
  if (!text(graph.workflowHash)) return { error: "graphError" };
  if (
    previous &&
    graph.workflowHash !== previous.workflowHash &&
    confirmedHash !== graph.workflowHash
  )
    return { error: "version" };
  if (!form.label.trim()) return { error: "invalidLabel" };
  if (!safeNumbers(item.taskContract) || !safeNumbers(item.agentControls))
    return { error: "unsafeNumber" };
  const task = item.taskContract;
  const p = task?.profile;
  const nextMap = { ...map };
  const controls = { ...item.agentControls };
  const ui = { ...p?.ui };
  const defaults = { ...p?.defaults };
  const candidates = new Map(graph.candidates.map((c) => [c.path, c]));
  const original = startProfile(item, map);
  const conflict = applySampling(form.sampling, graph, nextMap, controls, copy);
  if (conflict !== undefined)
    return { error: "samplingError", detail: conflict };
  for (const r of original.rows) {
    if (form.rows.some((row) => row.original === r.name)) continue;
    delete nextMap[r.name];
    delete ui[r.name];
    delete defaults[r.name];
    // 删除映射不能让内置同名语义意外恢复写权限。
    controls[r.name] = { ...controls[r.name], exposure: "locked" };
  }
  const auto = automaticMap(graph);
  const claimed = new Map<string, string>();
  const standardNames = new Set<string>();
  for (const row of form.standard) {
    const { name, path, multiple, exposure } = row;
    if (!roles.some((k) => k === name) || standardNames.has(name))
      return { error: "invalidName", detail: name };
    standardNames.add(name);
    if ((multiple && path) || multiple?.some((p) => !p.trim()))
      return { error: "invalidPath", detail: name };
    if (multiple)
      nextMap[name] = !multiple.length && map[name] === "" ? "" : multiple;
    else if (path) nextMap[name] = path;
    else delete nextMap[name];
    const paths = rolePaths(row, auto);
    for (const dest of paths) {
      const c = graph.candidates.find(
        (c) => canonical(c.path) === canonical(dest),
      );
      if (
        (!c || !acceptsRole(name, c)) &&
        (name === "prompt" || path || multiple)
      )
        return { error: "invalidPath", detail: dest };
      if (claimed.has(canonical(dest)) || advancedOnly(dest))
        return { error: "invalidPath", detail: dest };
      claimed.set(canonical(dest), name);
    }
    if (!setExposure(controls, name, exposure))
      return { error: "denied", detail: name };
    if (Object.keys(row.ui).length) ui[name] = row.ui;
    if (stage(name)) {
      if (!row.value) delete defaults[name];
      else if (paths.length) {
        const c = graph.candidates.find(
          (c) => canonical(c.path) === canonical(paths[0]),
        );
        if (!c) return { error: "invalidPath", detail: name };
        defaults[name] = readDefault(row.value, c.type);
      } else return { error: "invalidDefault", detail: name };
    }
  }
  const protectedSet = protectedPaths(auto, map, nextMap);
  const hasPrompt = Array.from(claimed.values()).includes("prompt");
  const used = new Set<string>();
  for (const row of form.rows) {
    const { name, path, exposure } = row;
    const c = candidates.get(path);
    if (
      !custom(name) ||
      used.has(name) ||
      (row.original
        ? name !== row.original || !original.rows.some((r) => r.name === name)
        : [nextMap, ui, defaults].some((m) => Object.hasOwn(m, name)))
    )
      return { error: "invalidName", detail: name };
    if (!row.original && Object.hasOwn(controls, name)) {
      if (controls[name].exposure !== "locked")
        return { error: "invalidName", detail: name };
      if (exposure !== "locked" || row.ui.editable === true)
        return { error: "rebindLocked", detail: name };
    }
    used.add(name);
    if (
      !c ||
      c.type === "image" ||
      Object.entries(nextMap).some(
        ([k, v]) =>
          k !== name &&
          (Array.isArray(v) ? v : [v]).some(
            (v) => canonical(v) === canonical(path),
          ),
      )
    )
      return { error: "invalidPath", detail: path };
    if (
      advancedOnly(name) ||
      isSpecial(path) ||
      protectedSet.has(canonical(path)) ||
      claimed.has(canonical(path))
    )
      return { error: "denied", detail: name };
    if (!setExposure(controls, name, exposure))
      return { error: "denied", detail: name };
    if (
      row.ui.step !== undefined &&
      (!Number.isFinite(row.ui.step) || row.ui.step <= 0)
    )
      return { error: "invalidStep", detail: name };
    nextMap[name] = path;
    if (Object.keys(row.ui).length) ui[name] = row.ui;
    if (row.tree) {
      const result = treeValue(row.tree);
      if ("error" in result) return { error: result.error, detail: name };
      defaults[name] = result.value;
    } else if (row.value === "" && !row.explicitEmpty) delete defaults[name];
    else defaults[name] = readDefault(row.value, c.type);
  }
  // 高级 JSON 中的多目标和自动语义也占用物理落点，不能借 inputs. 或大小写重绑。
  for (const [name, value] of Object.entries({ ...auto, ...nextMap })) {
    if (standardNames.has(name)) continue;
    for (const path of targets(value)) {
      if (claimed.has(canonical(path)))
        return { error: "invalidPath", detail: path };
    }
  }
  // 也校验来自高级 JSON 的默认值，不能仅凭 ui.hidden 或节点 schema 授权。
  for (const [name, value] of Object.entries(defaults)) {
    if (!safeNumbers(value)) return { error: "unsafeNumber", detail: name };
    const paths = targets(nextMap[name] ?? auto[name]);
    if (!paths.length) return { error: "invalidDefault", detail: name };
    for (const path of paths) {
      const c = graph.candidates.find(
        (c) => canonical(c.path) === canonical(path),
      );
      if (
        !c ||
        protectedSet.has(canonical(c.path)) ||
        !acceptsDefault(
          name,
          c.path,
          controls[name]?.exposure ?? "",
          ui[name]?.editable,
        ) ||
        !validValue(value, c, controls[name] ?? {})
      )
        return { error: "invalidDefault", detail: name };
    }
  }
  const inputs = { ...task?.inputs };
  const paths = new Set<string>();
  for (const key of Object.keys(inputs)) if (slot.test(key)) delete inputs[key];
  for (const [index, ref] of form.references.entries()) {
    const path = ref.nodePath;
    if (
      !path ||
      !text(ref.role) ||
      candidates.get(path)?.type !== "image" ||
      paths.has(path)
    )
      return { error: "invalidReference", detail: imageKey(index) };
    paths.add(path);
    inputs[imageKey(index)] = ref;
  }
  const imageCandidates = graph.candidates.filter((c) => c.type === "image");
  if (form.operation === "t2i" && (paths.size || imageCandidates.length))
    return { error: "imageHint" };
  if (
    (form.operation !== "t2i" && !paths.size) ||
    imageCandidates.some((c) => !paths.has(c.path))
  )
    return { error: "invalidReference" };
  if (needsPrompt(form.operation) && !hasPrompt)
    return { error: "missingPrompt" };
  if (
    new Set(form.outputs).size !== form.outputs.length ||
    form.outputs.some((id) => !graph.outputNodes.some((n) => n.id === id))
  )
    return { error: "invalidOutput" };
  const label = form.label.trim();
  const profile: Profile = {
    ...p,
    label,
    ...(form.imageSyntax ? { imageSyntax: form.imageSyntax } : {}),
    workflowHash: graph.workflowHash,
    revision: 1,
    ui,
    defaults: Object.keys(defaults).length ? defaults : undefined,
  };
  const nextTask: ImageGenTaskContract = {
    ...task,
    taskFamily: "image",
    operation: form.operation,
    profile,
  };
  if (task?.inputs || form.references.length) nextTask.inputs = inputs;
  if (task?.outputs || form.outputs.length)
    nextTask.outputs = {
      ...task?.outputs,
      adapter: "image",
      nodeIds: form.outputs.length ? form.outputs : undefined,
    };
  const next = {
    ...item,
    name: label,
    paramMap:
      JSON.stringify(map) === JSON.stringify(nextMap)
        ? item.paramMap
        : JSON.stringify(nextMap, null, 2),
    agentControls: Object.keys(controls).length ? controls : undefined,
    taskContract: nextTask,
  };
  if (previous && !copy) {
    // 不能使用已被高级编辑器改动的草稿作为面板基线。独立调用时回退到输入项。
    const channel = revisionContext?.channel ?? {
      paramMap: JSON.stringify(map),
    };
    const before =
      revisionContext?.baseline ??
      profileExecutionKey(
        { ...item, taskContract: { ...task, profile: previous } },
        channel,
      );
    profile.revision =
      previous.revision + Number(before !== profileExecutionKey(next, channel));
    if (!Number.isSafeInteger(profile.revision))
      return { error: "invalidJson" };
  }
  return { item: next };
}
