/**
 * 绘图工作台的 ComfyUI 实时契约。
 *
 * 绑定工作流使用本地完整描述，不能用 Agent 裁剪过的可写摘要替代表单契约。
 * 仅没有文件绑定的旧模型使用原 MCP 读取方式。
 * 本模块做三件事：取契约、把契约翻译成工作台控件描述、把「提交侧的确定性
 * 规则」（缓存键 / 种子 / 工作流白名单）收成纯函数。控件可写性、范围、推荐值
 * 全部来自契约（范围已是「节点边界 ∩ agentControls」），这里不加自己的规则；
 * 纯函数部分则刻意不碰 React，便于用 `npm run check:drawing` 直接断言。
 */

import { drawingJson, parseDrawingJson } from "./drawingJson.ts";
import type { ModelCapabilities } from "./modelCapabilities";
import type { ImageGenTaskContract } from "../sidebar/imagegenSettings/types";
type Profile = NonNullable<ImageGenTaskContract["profile"]>;
type Schema = Record<string, unknown> & {
  type?: string;
  minimum?: number;
  maximum?: number;
  multipleOf?: number;
  enum?: unknown[];
  "x-layoutStructure"?: string;
};

/** 契约里的一个语义输入（只读子集，字段与 Rust `ContractInput` 一致）。 */
export type ComfyContractInput = {
  name: string;
  valueType: string;
  exposure: string;
  exposed: boolean;
  workbenchEditable?: boolean;
  agentWritable?: boolean;
  templateValue?: unknown;
  presetValue?: unknown;
  effectiveDefault?: unknown;
  defaultSource?: "template" | "preset";
  role?: string;
  resolvedFrom?: string;
  description?: string;
  recommended?: string | null;
  example?: unknown;
  schema?: Schema | null;
};
export type ComfyContract = {
  inputs: ComfyContractInput[];
  warnings: string[];
  workflowHash?: string;
  executionHash?: string;
};

/** 只从可写契约推导控件。预设提供展示提示，不能扩大权限或更改参数类型。 */
export type ComfyScalarControl = {
  name: string;
  kind:
    "integer" | "number" | "enum" | "string" | "boolean" | "array" | "object";
  schema: Schema;
  label: string;
  group?: string;
  widget?: string;
  source: "preset" | "template";
  agentWritable?: boolean;
  resolvedFrom?: string;
  exposure: "basic" | "advanced";
  min?: number;
  max?: number;
  step?: number;
  options?: string[];
  templateValue?: string;
  recommended?: string;
  description?: string;
};

/** 契约翻译出的工作台能力。 */
export type ComfyWorkbenchControls = {
  writable: ReadonlyMap<string, ComfyContractInput>;
  /** 展示策略和写权限分开；隐藏字段不产生表单覆盖。 */
  visible: ReadonlyMap<string, ComfyContractInput>;
  imageSlots: number;
  roles: string[];
  /** 能力覆盖（并入 `ModelCapabilities`，与执行侧同源）。 */
  capabilities: Partial<ModelCapabilities>;
  /** width / height 都可写：显示尺寸选择。 */
  sizeWritable: boolean;
  /** negative 可写：显示负向词输入（留空沿用模板）。 */
  negativeWritable: boolean;
  /** 模板负向词（占位符展示）。 */
  negativeTemplate: string;
  /** 其余可写标量（steps / cfg / 将来开放的 sampler 等），通过 `params` 语义键提交。 */
  scalars: ComfyScalarControl[];
  /**
   * 结构化布局控件（`schema.x-layoutStructure` 存在时）。
   * 有它才显示「编辑布局」入口；没有就完全不提，避免给不认识的对象输入。
   */
  layout: ComfyLayoutControl | null;
};

/** 布局条目：`box` 是 `[x1, y1, x2, y2]`（左上、右下），不是 `[x, y, w, h]`。 */
export type ComfyLayoutItem = {
  enabled?: boolean;
  label: "object" | "text" | "character";
  caption?: string;
  text?: string;
  box: [number, number, number, number];
};

export type ComfyLayout = {
  width?: number;
  height?: number;
  items: ComfyLayoutItem[];
};

export type ComfyLayoutControl = {
  name: string;
  exposure: "basic" | "advanced";
  description?: string;
  /** 工作流里的完整布局结构标记（当前只认 `moss`）。 */
  structure: string;
};

export const MOSS_MAX_ITEMS = 16;
export const MOSS_MIN_BOX = 8;

/** 布局校验失败的原因（条目下标从零开始，由界面翻译）。 */
export type ComfyLayoutError =
  | {
      code:
        | "badLayout"
        | "badSize"
        | "badLayoutCaption"
        | "mixedLayout"
        | "empty"
        | "noEnabled"
        | "tooMany";
    }
  | {
      code:
        | "badItem"
        | "badEnabled"
        | "badLabel"
        | "mixedItem"
        | "badBox"
        | "boxOrder"
        | "boxBounds"
        | "boxTooSmall"
        | "captionRequired"
        | "badText"
        | "textRequired";
      index: number;
    };

/** 由顶层参数或专用控件承载的语义：不进通用标量列表。 */
const DEDICATED_SEMANTICS = new Set([
  "prompt",
  "negative",
  "seed",
  "width",
  "height",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * 从工具返回文本里找出 describe 载荷。
 *
 * 兼容两种外形：工具直接返回的 JSON，以及 MCP `content[].text` 包装。
 */
const findDescribePayload = (
  value: unknown,
  depth = 0,
): Record<string, unknown> | null => {
  if (depth > 3) {
    return null;
  }
  if (typeof value === "string") {
    try {
      return findDescribePayload(parseDrawingJson(value), depth + 1);
    } catch {
      return null;
    }
  }
  if (!isRecord(value)) {
    return null;
  }
  if (Array.isArray(value.inputs)) return { contract: value };
  if (isRecord(value.contract)) {
    return value;
  }
  if (Array.isArray(value.content)) {
    for (const block of value.content) {
      if (isRecord(block) && typeof block.text === "string") {
        const found = findDescribePayload(block.text, depth + 1);
        if (found) {
          return found;
        }
      }
    }
  }
  return null;
};

/** 解析 describe 返回文本；拿不到合法契约时返回 null（调用方退回保守基线）。 */
export const parseComfyContract = (raw: string): ComfyContract | null => {
  const payload = findDescribePayload(raw);
  if (
    payload?.draftErrors ||
    payload?.profileStale === true ||
    payload?.ok === false
  )
    return null;
  const contract = payload?.contract;
  if (!isRecord(contract) || !Array.isArray(contract.inputs)) {
    return null;
  }
  const inputs: ComfyContractInput[] = [];
  for (const item of contract.inputs) {
    if (!isRecord(item) || typeof item.name !== "string") {
      continue;
    }
    inputs.push({
      name: item.name,
      valueType: typeof item.valueType === "string" ? item.valueType : "",
      exposure: typeof item.exposure === "string" ? item.exposure : "locked",
      exposed: item.exposed === true,
      workbenchEditable:
        item.workbenchEditable === undefined
          ? undefined
          : item.workbenchEditable === true,
      agentWritable:
        typeof item.agentWritable === "boolean"
          ? item.agentWritable
          : undefined,
      role:
        typeof item.role === "string"
          ? item.role.trim() || undefined
          : undefined,
      templateValue: item.templateValue,
      presetValue: item.presetValue,
      effectiveDefault: item.effectiveDefault,
      defaultSource:
        item.defaultSource === "preset" || item.defaultSource === "template"
          ? item.defaultSource
          : undefined,
      resolvedFrom:
        typeof item.resolvedFrom === "string" ? item.resolvedFrom : undefined,
      description:
        typeof item.description === "string" ? item.description : undefined,
      recommended:
        typeof item.recommended === "string" ? item.recommended : null,
      example: item.example,
      schema: isRecord(item.schema)
        ? (item.schema as ComfyContractInput["schema"])
        : null,
    });
  }
  const warnings = Array.isArray(contract.warnings)
    ? contract.warnings.filter(
        (warning): warning is string => typeof warning === "string",
      )
    : [];
  const execution = payload?.executionHash ?? contract.executionHash;
  const hash = payload?.workflowHash ?? contract.workflowHash;
  if (
    payload?.workflowHash !== undefined &&
    contract.workflowHash !== undefined &&
    payload.workflowHash !== contract.workflowHash
  )
    return null;
  return {
    inputs,
    warnings,
    executionHash: typeof execution === "string" ? execution : undefined,
    workflowHash: typeof hash === "string" ? hash : undefined,
  };
};

/** 无 profile 保留旧协议；新预设必须有相符的实时指纹，绝不回退为旧请求。 */
export function workflowBinding(
  contract: ComfyContract | null,
  profile?: Profile,
) {
  const workflowHash = contract?.workflowHash;
  if (!profile)
    return {
      blocked: false,
      args: workflowHash ? { workflowHash } : {},
    } as const;
  if (
    !workflowHash?.trim() ||
    workflowHash !== profile.workflowHash ||
    !Number.isSafeInteger(profile.revision) ||
    profile.revision < 0
  ) {
    return { blocked: true, args: {} } as const;
  }
  return {
    blocked: false,
    args: { workflowHash, profileRevision: profile.revision },
  } as const;
}

/** 显式绑定的本地工作流不能降级成 Agent 摘要，失败只允许手动刷新。 */
export const fetchComfyContract = async (
  channelId: string,
  model: string,
  binding?: {
    workflow: string;
    baseUrl?: string;
    paramMap?: string;
    agentControls?: unknown;
    taskContract?: ImageGenTaskContract;
  },
): Promise<ComfyContract | null> => {
  try {
    const raw = binding?.workflow
      ? await window.snow.describeComfyuiWorkflow(
          binding.workflow,
          binding.baseUrl,
          binding.paramMap,
          drawingJson(binding.agentControls),
          drawingJson(binding.taskContract),
        )
      : await window.snow.callMcpTool(
          "comfyui-describe",
          JSON.stringify({ server: channelId, model }),
        );
    const parsed = parseComfyContract(raw);
    if (parsed) return parsed;
  } catch {
    /* 不把原始默认值或路径记入日志。 */
  }
  void window.snow.writeLog?.("WARN", {
    module: "drawing/comfyContract",
    function: "fetchComfyContract",
    message: "Workflow description unavailable",
    input: `${channelId} | ${model}`,
  });
  return null;
};

// 后端的明确拒绝不可由本地 UI 覆盖；旧契约才从 editable / 原暴露推导。
function isWritable(input: ComfyContractInput, profile?: Profile) {
  const editable = profile?.ui?.[input.name]?.editable;
  if (editable === false) return false;
  return (
    input.workbenchEditable ??
    editable ??
    (input.exposed &&
      (input.exposure === "basic" || input.exposure === "advanced"))
  );
}
const has = (obj: object | undefined, name: string) =>
  !!obj && Object.prototype.hasOwnProperty.call(obj, name);
const numeric = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

export function workflowDefault(input?: ComfyContractInput, profile?: Profile) {
  if (!input) return { source: "template" as const, value: undefined };
  const source =
    input.defaultSource ??
    (input.presetValue != null || has(profile?.defaults, input.name)
      ? "preset"
      : "template");
  const value =
    input.effectiveDefault ??
    (source === "preset"
      ? (input.presetValue ?? profile?.defaults?.[input.name])
      : undefined) ??
    input.templateValue ??
    input.schema?.default ??
    input.example;
  return { source, value };
}

// 混合枚举中字符串 "0" 与数字 0 不得共用同一个表单值。
function enumToken(value: unknown, options: unknown[]): string {
  return typeof value === "string" &&
    value.trim() &&
    options.every((x) => typeof x === "string" && !!x.trim())
    ? value
    : drawingJson(value);
}
function toScalarControl(
  input: ComfyContractInput,
  profile?: Profile,
): ComfyScalarControl | null {
  const ui = profile?.ui?.[input.name];
  const schema = input.schema ?? {};
  const options = Array.isArray(schema.enum)
    ? schema.enum.map((value) => enumToken(value, schema.enum!))
    : undefined;
  const kind = options ? "enum" : (schema.type ?? input.valueType);
  if (
    kind !== "integer" &&
    kind !== "number" &&
    kind !== "boolean" &&
    kind !== "string" &&
    kind !== "object" &&
    kind !== "array" &&
    kind !== "enum"
  )
    return null;
  if (kind === "enum" && !options?.length) return null;
  const { source, value } = workflowDefault(input, profile);
  const step = numeric(ui?.step);
  return {
    name: input.name,
    kind,
    schema,
    options,
    exposure: input.exposure === "basic" ? "basic" : "advanced",
    label: ui?.label?.trim() || input.name,
    group: ui?.group?.trim(),
    widget: ui?.widget,
    source,
    agentWritable: input.agentWritable,
    resolvedFrom: input.resolvedFrom,
    min: numeric(schema.minimum),
    max: numeric(schema.maximum),
    step:
      step && step > 0
        ? step
        : (numeric(schema.multipleOf) ?? (kind === "integer" ? 1 : undefined)),
    templateValue: typeof value === "string" ? value : drawingJson(value),
    recommended: input.recommended ?? undefined,
    description: input.description,
  };
}

export const deriveComfyWorkbenchControls = (
  contract: ComfyContract,
  task?: ImageGenTaskContract,
): ComfyWorkbenchControls => {
  const profile = task?.profile;
  const writable = new Map<string, ComfyContractInput>();
  const blocked = new Set(["__proto__", "prototype", "constructor"]);
  for (const input of contract.inputs) {
    if (!isWritable(input, profile) || writable.has(input.name))
      blocked.add(input.name);
    else writable.set(input.name, input);
  }
  for (const name of blocked) writable.delete(name);
  const visible = new Map(
    [...writable].filter(([name]) => !profile?.ui?.[name]?.hidden),
  );
  const imageSlots = contract.inputs.filter(
    (input) => /^image\d*$/.test(input.name) || input.valueType === "image",
  ).length;
  const scalars: ComfyScalarControl[] = [];
  let layout: ComfyLayoutControl | null = null;
  for (const input of visible.values()) {
    if (
      DEDICATED_SEMANTICS.has(input.name) ||
      /^image\d*$/.test(input.name) ||
      input.valueType === "image"
    )
      continue;
    if (input.schema?.["x-layoutStructure"] === "moss") {
      layout ??= {
        name: input.name,
        structure: "moss",
        exposure: input.exposure === "basic" ? "basic" : "advanced",
        description: input.description,
      };
      continue;
    }
    const control = toScalarControl(input, profile);
    if (control) scalars.push(control);
  }
  // 图片按 image / image2 / ... 注入；不能跨过锁定的槽位，也不能按字典序重排。
  const roles: string[] = [];
  // 显式角色的张数是硬约束；不能再开放契约里额外探测到的模板图片。
  const slotLimit = presetReferenceCount(task) || writable.size;
  let explicit = true;
  for (let i = 1; i <= slotLimit; i++) {
    const key = i === 1 ? "image" : `image${i}`;
    const slot = visible.get(key);
    if (!slot) break;
    const mapping = task?.inputs?.[key];
    explicit &&=
      !!slot.role ||
      slot.resolvedFrom === "paramMap" ||
      !!mapping?.nodePath?.trim();
    if (i > 1 && !explicit) {
      roles.length = 1;
      break;
    }
    roles.push(
      slot.role ??
        mapping?.role ??
        (isImageProcess(task) ? "base" : "reference"),
    );
  }
  const negative = workflowDefault(visible.get("negative"), profile).value;
  return {
    writable,
    visible,
    imageSlots,
    roles,
    capabilities: {
      supportsSeed: visible.has("seed"),
      supportsReference: roles.length > 0,
      maxReferenceImages: roles.length,
    },
    sizeWritable: visible.has("width") && visible.has("height"),
    negativeWritable: visible.has("negative"),
    negativeTemplate: typeof negative === "string" ? negative : "",
    scalars,
    layout,
  };
};

type LayoutSize = { width: number; height: number };
const hasBbox = (value: object) =>
  has(value, "bbox") ||
  has(value, "bbox_coord_space") ||
  has(value, "bbox_format");
const validDimension = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function boxIssue(
  box: unknown,
  index: number,
  size: LayoutSize,
  checkMinimum: boolean,
): ComfyLayoutError | null {
  if (
    !Array.isArray(box) ||
    box.length !== 4 ||
    !box.every(Number.isSafeInteger)
  )
    return { code: "badBox", index };
  const [x1, y1, x2, y2] = box;
  if (x1 < 0 || y1 < 0 || x1 >= x2 || y1 >= y2)
    return { code: "boxOrder", index };
  if (x2 > size.width || y2 > size.height) return { code: "boxBounds", index };
  if (checkMinimum && (x2 - x1 < MOSS_MIN_BOX || y2 - y1 < MOSS_MIN_BOX))
    return { code: "boxTooSmall", index };
  return null;
}

/** 仅用于 MOSS。读取旧草稿只要求能安全编辑；应用和提交必须满足完整契约。 */
function checkMossLayout(
  layout: unknown,
  mode: "read" | "submit",
  size?: LayoutSize | null,
): ComfyLayoutError | null {
  const strict = mode === "submit";
  if (!isRecord(layout)) return { code: "badLayout" };
  if (hasBbox(layout) && (strict || !Array.isArray(layout.items)))
    return { code: "mixedLayout" };
  if (!Array.isArray(layout.items)) return { code: "badLayout" };
  if (strict && !layout.items.length) return { code: "empty" };
  if (strict && layout.items.length > MOSS_MAX_ITEMS)
    return { code: "tooMany" };
  if (layout.caption !== undefined && typeof layout.caption !== "string")
    return { code: "badLayoutCaption" };
  const { width, height } = layout;
  if (
    (width !== undefined && !validDimension(width)) ||
    (height !== undefined && !validDimension(height)) ||
    (size && (!validDimension(size.width) || !validDimension(size.height)))
  )
    return { code: "badSize" };
  // 历史记录缺尺寸才借用画布；提交时原始坐标和当前画布都不能越界。
  const limit = (declared: number | undefined, current?: number) =>
    strict
      ? Math.min(declared ?? Infinity, current ?? Infinity)
      : (declared ?? current ?? Infinity);
  const bounds = {
    width: limit(width, size?.width),
    height: limit(height, size?.height),
  };
  for (const [index, item] of layout.items.entries()) {
    if (!isRecord(item)) return { code: "badItem", index };
    if (hasBbox(item) && (strict || !Array.isArray(item.box)))
      return { code: "mixedItem", index };
    if (item.enabled !== undefined && typeof item.enabled !== "boolean")
      return { code: "badEnabled", index };
    const { label = "object", caption, text } = item;
    if (label !== "object" && label !== "text" && label !== "character")
      return { code: "badLabel", index };
    const issue = boxIssue(item.box, index, bounds, strict);
    if (issue) return issue;
    if (
      (strict || caption !== undefined) &&
      (typeof caption !== "string" || (strict && !caption.trim()))
    )
      return { code: "captionRequired", index };
    if (
      strict &&
      label === "text" &&
      (typeof text !== "string" || !text.trim())
    )
      return { code: "textRequired", index };
    if (text !== undefined && typeof text !== "string")
      return { code: label === "text" ? "textRequired" : "badText", index };
  }
  if (strict && layout.items.every((item) => item.enabled === false))
    return { code: "noEnabled" };
  return null;
}

export const validateLayout = (layout: ComfyLayout, size?: LayoutSize | null) =>
  checkMossLayout(layout, "submit", size);

/** 后端只同步宽高。源框不合法时保留原稿供修正，不能靠放大、取整或裁切掩盖错误。 */
export const scaleLayout = (
  layout: ComfyLayout,
  from: LayoutSize,
  to: LayoutSize,
): ComfyLayout => {
  if (
    ![from.width, from.height, to.width, to.height].every(validDimension) ||
    (layout.width !== undefined && layout.width !== from.width) ||
    (layout.height !== undefined && layout.height !== from.height) ||
    layout.items.some((item, index) => boxIssue(item?.box, index, from, true))
  )
    return layout;
  return {
    ...layout,
    width: to.width,
    height: to.height,
    items: layout.items.map((item): ComfyLayoutItem => {
      const [x1, y1, x2, y2] = item.box;
      return {
        ...item,
        box: [
          Math.round((x1 * to.width) / from.width),
          Math.round((y1 * to.height) / from.height),
          Math.round((x2 * to.width) / from.width),
          Math.round((y2 * to.height) / from.height),
        ],
      };
    }),
  };
};

/** 保留旧布局的扩展字段和原文；可读不等于可提交。 */
export function parseLayoutJson(
  text: string,
  fallbackSize?: LayoutSize,
):
  | { layout: ComfyLayout; error?: never }
  | {
      layout?: never;
      error: ComfyLayoutError | { code: "json"; detail: string };
    } {
  let parsed: unknown;
  try {
    parsed = parseDrawingJson(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { error: { code: "json", detail } };
  }
  const error = checkMossLayout(parsed, "read", fallbackSize);
  if (error) return { error };
  const layout = parsed as ComfyLayout;
  return {
    layout: {
      ...layout,
      items: layout.items.map((item) => ({
        ...item,
        label: item.label ?? "object",
      })),
    },
  };
}

/** 布局校验错误 → i18n key（界面自己补 defaultValue 与 index）。 */
export const layoutErrorI18nKey = (error: ComfyLayoutError): string =>
  `rightPanel.aiDrawing.layout.err.${error.code}`;

/** 校验后只省略未定义的可选字段，保留原文、空白和扩展字段。 */
export const normalizeLayoutForSubmit = (layout: ComfyLayout): ComfyLayout => ({
  ...layout,
  items: layout.items.map(({ text, ...item }) =>
    text === undefined ? item : { ...item, text },
  ),
});

export type ComfyParamValue =
  string | number | bigint | boolean | unknown[] | Record<string, unknown>;

/** 只转换表单最外层；JSON 内部不把 "false"、"0" 等字符串强转。 */
export function matchesComfySchema(
  value: unknown,
  schema: Schema = {},
): boolean {
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false;
  if (has(schema, "const") && schema.const !== value) return false;
  if (typeof value === "bigint") {
    if (schema.type && !["integer", "number", "enum"].includes(schema.type))
      return false;
    const { minimum, maximum, multipleOf, exclusiveMinimum, exclusiveMaximum } =
      schema;
    return (
      value >= -(1n << 63n) &&
      value < 1n << 64n &&
      (minimum === undefined || value >= minimum) &&
      (maximum === undefined || value <= maximum) &&
      ((typeof exclusiveMinimum !== "number" &&
        typeof exclusiveMinimum !== "bigint") ||
        value > exclusiveMinimum) &&
      ((typeof exclusiveMaximum !== "number" &&
        typeof exclusiveMaximum !== "bigint") ||
        value < exclusiveMaximum) &&
      (multipleOf === undefined ||
        (Number.isSafeInteger(multipleOf) &&
          multipleOf > 0 &&
          value % BigInt(multipleOf) === 0n))
    );
  }
  if (
    schema.type === "integer"
      ? !Number.isSafeInteger(value)
      : schema.type &&
        schema.type !== "enum" &&
        schema.type !==
          (value === null
            ? "null"
            : Array.isArray(value)
              ? "array"
              : typeof value)
  )
    return false;
  if (typeof value === "number") {
    if (
      !Number.isFinite(value) ||
      (Number.isInteger(value) && !Number.isSafeInteger(value))
    )
      return false;
    if (
      (schema.minimum !== undefined && value < schema.minimum) ||
      (schema.maximum !== undefined && value > schema.maximum)
    )
      return false;
    if (
      (typeof schema.exclusiveMinimum === "number" &&
        value <= schema.exclusiveMinimum) ||
      (typeof schema.exclusiveMaximum === "number" &&
        value >= schema.exclusiveMaximum)
    )
      return false;
    if (schema.multipleOf !== undefined) {
      const q = value / schema.multipleOf;
      if (
        !(schema.multipleOf > 0) ||
        !Number.isFinite(q) ||
        Math.abs(q - Math.round(q)) > Number.EPSILON * Math.abs(q) * 2
      )
        return false;
    }
  }
  if (typeof value === "string") {
    const length = Array.from(value).length;
    if (
      length < (numeric(schema.minLength) ?? 0) ||
      length > (numeric(schema.maxLength) ?? Infinity)
    )
      return false;
    if (typeof schema.pattern === "string") {
      try {
        if (!new RegExp(schema.pattern, "u").test(value)) return false;
      } catch {
        return false;
      }
    }
  }
  if (Array.isArray(value)) {
    if (
      value.length < (numeric(schema.minItems) ?? 0) ||
      value.length > (numeric(schema.maxItems) ?? Infinity)
    )
      return false;
    if (
      schema.uniqueItems &&
      new Set(value.map((x) => drawingJson(x))).size !== value.length
    )
      return false;
    return value.every((item, i) => {
      const rule = Array.isArray(schema.items)
        ? (schema.items[i] ?? schema.additionalItems)
        : schema.items;
      return (
        rule !== false && matchesComfySchema(item, isRecord(rule) ? rule : {})
      );
    });
  }
  if (isRecord(value)) {
    const props = isRecord(schema.properties) ? schema.properties : {};
    if (
      Array.isArray(schema.required) &&
      schema.required.some((key) => typeof key !== "string" || !has(value, key))
    )
      return false;
    const keys = Object.keys(value);
    if (
      keys.length < (numeric(schema.minProperties) ?? 0) ||
      keys.length > (numeric(schema.maxProperties) ?? Infinity)
    )
      return false;
    return keys.every((key) => {
      const rule = has(props, key) ? props[key] : schema.additionalProperties;
      return (
        rule !== false &&
        matchesComfySchema(value[key], isRecord(rule) ? rule : {})
      );
    });
  }
  return true;
}

export const coerceScalarValue = (
  control: ComfyScalarControl,
  raw: string,
): { value?: ComfyParamValue; error?: string } => {
  const text = raw.trim();
  if (!text) return {};
  const error = `${control.name}: ${control.kind}`;
  let value: unknown;
  const schema = control.schema ?? {};
  switch (control.kind) {
    case "enum": {
      const index = control.options?.indexOf(raw) ?? -1;
      if (index < 0) return { error: `${control.name} 不在可选值内` };
      value = schema.enum ? schema.enum[index] : raw;
      break;
    }
    case "boolean":
      if (text !== "true" && text !== "false") return { error };
      value = text === "true";
      break;
    case "array":
    case "object":
      try {
        value = parseDrawingJson(text);
      } catch {
        return { error };
      }
      if (control.kind === "array" ? !Array.isArray(value) : !isRecord(value))
        return { error };
      break;
    case "string":
      value = raw;
      break;
    default:
      if (!/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text))
        return { error };
      value = Number(text);
      if (!Number.isSafeInteger(value) && /^-?\d+$/.test(text))
        value = BigInt(text);
      if (
        control.kind === "integer" &&
        typeof value !== "bigint" &&
        !Number.isSafeInteger(value)
      )
        return { error };
  }
  if (
    value == null ||
    !matchesComfySchema(value, {
      minimum: control.min,
      maximum: control.max,
      ...schema,
    })
  )
    return { error };
  return { value: value as ComfyParamValue };
};

/**
 * 工作台「留空随机」使用的种子范围（与聊天卡片「生成变体」一致）。
 *
 * **这是工作台层的交互决定，不是 API 语义**：工具调用省略 `seed` 时后端仍
 * 沿用模板 seed（Agent 复现依赖这条），只有工作台点「生成」时才会主动注入
 * 一个随机值 —— 否则模板 seed 固定时同一提示词永远出同一张图。
 */
export const randomWorkflowSeed = (): number =>
  Math.floor(Math.random() * 2_147_483_647);

/**
 * 显式种子输入 → 提交值。
 *
 * 只接受非负安全整数。此前用 `Number()` + `Math.round()` 提交，超过
 * `2^53 − 1` 的种子会被静默舍入：界面显示「已固定」，实际提交的是另一个值。
 * 这里宁可拒绝，也不提交变形值；空字符串返回 `{}`（「留空」的语义由调用方定）。
 */
export const coerceSeedValue = (
  raw: string,
): { value?: number; error?: string } => {
  const text = raw.trim();
  if (text === "") {
    return {};
  }
  if (!/^\d+$/.test(text)) {
    return { error: `种子必须是非负整数（当前「${text}」）` };
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value)) {
    return {
      error: `种子超出安全整数范围（最大 ${Number.MAX_SAFE_INTEGER}），已保留输入但不会提交；请改用范围内的整数`,
    };
  }
  return { value };
};

/**
 * 本次请求的 seed 决策（三态，供提交前统一判定）。
 *
 * - 用户填写 → 校验后**原值**提交（不取整、不降精度）；
 * - 工作流模式留空 → 显式注入随机种子（见 `randomWorkflowSeed` 的说明）；
 * - 契约未就绪 → 不注入任何推测性种子，只提交用户明确填的值。
 */
export function workflowSeedValue(raw: string): {
  value?: number | bigint;
  error?: string;
} {
  const text = raw.trim();
  if (/^\d+$/.test(text)) {
    const value = BigInt(text);
    if (value > Number.MAX_SAFE_INTEGER && value < 1n << 64n) return { value };
  }
  return coerceSeedValue(raw);
}

export const resolveRequestSeed = (
  raw: string,
  options: {
    /** `false` = 模型明确不支持 seed；`undefined` = 未声明（沿用旧行为）。 */
    supportsSeed: boolean | undefined;
    /** ComfyUI 工作流模式。 */
    workflowDriven: boolean;
    /** 当前工作流契约是否已就绪（含 paramMap / agentControls 求交）。 */
    contractReady: boolean;
    /** 预设留空必须沿用默认值，不能像旧工作流一样自动写随机种子。 */
    usePresetDefault?: boolean;
  },
): { seed?: number | bigint; error?: string } => {
  const text = raw.trim();
  const allowed = options.supportsSeed !== false;
  if (text !== "") {
    if (!allowed) {
      return {};
    }
    const coerced =
      options.workflowDriven && options.contractReady
        ? workflowSeedValue(text)
        : coerceSeedValue(text);
    if (coerced.error) {
      return { error: coerced.error };
    }
    return coerced.value === undefined ? {} : { seed: coerced.value };
  }
  if (
    allowed &&
    options.workflowDriven &&
    options.contractReady &&
    !options.usePresetDefault
  ) {
    return { seed: randomWorkflowSeed() };
  }
  return {};
};

/** 仅显式声明的图槽要求精确数量，不能用可写槽数替代（锁定后会缩短）。 */
export function presetReferenceCount(task?: ImageGenTaskContract) {
  return Object.keys(task?.inputs ?? {}).filter((name) =>
    /^image\d*$/.test(name),
  ).length;
}

export function isImageProcess(task?: ImageGenTaskContract) {
  return task?.operation === "upscale" || task?.operation === "process";
}

export function workflowInputIssue({
  blocked,
  upscale,
  promptWritable,
  referenceCount,
  referenceSpan = referenceCount,
  ready,
  task,
  writableRoles,
  imageSlots,
}: {
  imageSlots?: number;
  blocked: boolean;
  upscale: boolean;
  promptWritable: boolean;
  referenceCount: number;
  /** 最后一个已占槽位的编号。快照是连续列表，编辑中的草稿不一定连续。 */
  referenceSpan?: number;
  ready: boolean;
  task?: ImageGenTaskContract;
  writableRoles?: readonly string[];
}):
  | "unavailable"
  | "needsImage"
  | "needsReference"
  | "exactReferences"
  | "referenceGap"
  | "locked"
  | null {
  // 与原生 Execution::resolve 一致：旧契约显式声明的角色也不能回退到模板图。
  const required = presetReferenceCount(task);
  for (let i = 1; i <= required; i++) {
    if (!has(task?.inputs, i === 1 ? "image" : `image${i}`))
      return "unavailable";
  }
  const process = upscale || isImageProcess(task);
  const needsImage =
    process ||
    (!!task && (imageSlots ?? writableRoles?.length ?? 0) > 0) ||
    task?.operation === "edit" ||
    task?.operation === "i2i";
  if (blocked || ((needsImage || required || task?.profile) && !ready))
    return "unavailable";
  if (
    writableRoles &&
    writableRoles.length < Math.max(required, needsImage ? 1 : 0)
  )
    return "unavailable";
  // 即便旧工作流只要求至少一张图，位置协议也无法表达中间缺口。
  if (referenceSpan !== referenceCount) return "referenceGap";
  if (required && referenceCount !== required) return "exactReferences";
  if (needsImage && !referenceCount)
    return upscale ? "needsImage" : "needsReference";
  return process || promptWritable ? null : "locked";
}

/** 图库单张引用只有追加成功才可回填提示词；迟到的旧草稿回调不改动界面。 */
export function galleryReferenceAction(result: {
  added: number;
  duplicate: boolean;
  overLimit: boolean;
}) {
  if (result.added > 0) return "added";
  if (result.overLimit) return "full";
  return result.duplicate ? "duplicate" : "ignore";
}

/** 影响 ComfyUI 契约的配置切片（契约缓存键的输入）。 */
export type ComfyContractKeyParts = {
  /** 工作台条目复合键（渠道|模型）。 */
  entryKey: string;
  /** 渠道端点：换一个 ComfyUI 实例就是另一套工作流。 */
  baseUrl?: string;
  /** 模型项工作流（空白则回退渠道级，与后端解析顺序一致）。 */
  itemWorkflow?: string;
  channelWorkflow?: string;
  /** 模型项参数映射（空白则回退渠道级）。 */
  itemParamMap?: string;
  channelParamMap?: string;
  agentControls?: unknown;
  taskContract?: unknown;
};

/** 取第一个非空白值（与后端「模型项为空则回退渠道级」同序）。 */
const firstNonBlank = (...values: Array<string | undefined>): string => {
  for (const value of values) {
    const text = (value ?? "").trim();
    if (text !== "") {
      return text;
    }
  }
  return "";
};

/**
 * 契约缓存键 = 条目 + 端点 + **实际生效**的工作流 / 映射 + 策略指纹。
 *
 * 少任何一项都会在设置页改动后继续命中旧契约：界面显示旧参数、提交却走新图，
 * 或者反过来。`baseUrl` 必须在键里——端点换了，同一份 workflow 文本也可能
 * 指向另一台机器上的另一套节点。
 */
export const comfyContractCacheKey = (parts: ComfyContractKeyParts): string =>
  drawingJson([
    parts.entryKey,
    (parts.baseUrl ?? "").trim(),
    firstNonBlank(parts.itemWorkflow, parts.channelWorkflow),
    firstNonBlank(parts.itemParamMap, parts.channelParamMap),
    parts.agentControls ?? null,
    parts.taskContract ?? null,
  ]);

/**
 * 由契约控件 + 表单文本组装 `params` 覆盖。
 *
 * 只**遍历当前契约的控件**，因此上一张工作流残留在表单里的键不会被带过去：
 * 换了模型后旧 `cfg` 就算还留在 state 里，也不在本次控件列表中，自然不提交。
 * 任一项越界即整单返回 error（提交前拦下，边界与执行侧同源）。
 *
 * 结构化布局只在**用户明确启用自定义布局**时提交：省略 = 沿用工作流模板
 * （与 API 语义一致，不拿界面默认值覆盖模板）。
 */
export const buildWorkflowParams = (
  controls: {
    scalars: ComfyScalarControl[];
    layout?: ComfyLayoutControl | null;
  },
  values: Record<string, string>,
  options?: {
    layout?: ComfyLayout | null;
    layoutSize?: { width: number; height: number } | null;
  },
): {
  params: Record<string, ComfyParamValue>;
  error?: string;
  layoutError?: ComfyLayoutError;
} => {
  const params: Record<string, ComfyParamValue> = {};
  for (const control of controls.scalars) {
    if (!has(values, control.name)) continue;
    const coerced = coerceScalarValue(control, values[control.name] ?? "");
    if (coerced.error) {
      return { params: {}, error: coerced.error };
    }
    if (coerced.value !== undefined) {
      params[control.name] = coerced.value;
    }
  }
  if (controls.layout?.structure === "moss" && options?.layout != null) {
    const invalid = validateLayout(options.layout, options.layoutSize);
    if (invalid) {
      return { params: {}, layoutError: invalid };
    }
    params[controls.layout.name] = normalizeLayoutForSubmit(options.layout);
  }
  return { params };
};

/**
 * 工作流模式下本次提交允许携带的顶层参数。
 *
 * 契约未就绪（读取中 / 读不到）时只放行纯提示词路径：`prompt` 必填，
 * `provider` / `model` 是路由，`seed` 仅在用户显式填写时才写入。尺寸、参考图、
 * 参数覆盖一律不提交 —— 它们能否真的落进图里尚未确认，靠基线能力猜着发
 * 等于把「界面没显示的参数」偷偷写进工作流。
 */
export const workflowRequestAllowedKeys = (options: {
  contractReady: boolean;
}): string[] =>
  options.contractReady
    ? [
        "prompt",
        "provider",
        "model",
        "seed",
        "mode",
        "images",
        "size",
        "negativePrompt",
        "params",
        "workflowHash",
        "executionHash",
        "profileRevision",
        "workflowChannelId",
        "workflowProfileId",
      ]
    : ["prompt", "provider", "model", "seed", "mode"];

/**
 * 取消后的清理结果（优先 cleanupOutcome，兼容旧版 cleanup 文案）。
 *
 * 后端只做「尽力清理」：排队中的任务能删，运行中的任务只有在引擎支持
 * `/api/jobs/{id}/cancel` 时才停得掉。界面上必须如实区分这几种情况，
 * 不能一律显示「已取消」—— 否则用户以为 GPU 停了，其实还在烧。
 */
export type CancelCleanupOutcome =
  | "interrupted"
  | "removedFromQueue"
  | "notSubmitted"
  | "alreadyFinished"
  | "engineStillRunning"
  | "unknown";

/** 优先使用明确终态；老版本的「不在队列」并不能证明已完成。 */
export const classifyCancelCleanup = (
  message: string,
  outcome?: unknown,
): CancelCleanupOutcome => {
  switch (outcome) {
    case "interrupted":
    case "removedFromQueue":
    case "notSubmitted":
    case "alreadyFinished":
    case "engineStillRunning":
    case "unknown":
      return outcome;
  }
  const text = message.toLowerCase();
  if (
    text.includes("before submit") ||
    text.includes("current request not submitted") ||
    text.includes("waiting for a concurrency slot")
  )
    return "notSubmitted";
  if (text.includes("engine still running")) return "engineStillRunning";
  if (text.includes("unknown") || text.includes("not in queue"))
    return "unknown";
  if (text.includes("removed from queue")) return "removedFromQueue";
  if (
    text.includes("already finished") ||
    text.includes("engine history confirmed completion")
  )
    return "alreadyFinished";
  if (/\binterrupted\b/.test(text) && !text.includes("not interrupted"))
    return "interrupted";
  return "unknown";
};

/** 点击停止不是终态。显式成功/失败优先，只有缺少终态的旧回执才按清理文案推断。 */
export function cancellationResult(
  raw: string,
  requested: boolean,
): CancelCleanupOutcome | null {
  let payload: unknown;
  let message = raw;
  try {
    // 某些旧回执在 JSON 后另附内联图片标签。
    const tag = raw.indexOf("\n@@image:");
    payload = JSON.parse(tag < 0 ? raw : raw.slice(0, tag));
  } catch {
    /* 旧版异常为纯文本 */
  }
  if (isRecord(payload)) {
    const status = payload.status;
    if (
      status === "completed" ||
      status === "success" ||
      status === "failed" ||
      status === "error"
    )
      return null;
    message = [payload.contentPreview, payload.message, payload.error]
      .filter((value) => typeof value === "string")
      .join("\n");
    if (
      status === "cancelled" ||
      status === "canceled" ||
      payload.errorCode === "cancelled"
    )
      return classifyCancelCleanup(message, payload.cleanupOutcome);
    if (
      (Array.isArray(payload.content) &&
        payload.content.some(
          (block) => isRecord(block) && block.type === "image",
        )) ||
      (Array.isArray(payload.remoteUrls) && payload.remoteUrls.length) ||
      (typeof payload.imageCount === "number" && payload.imageCount > 0)
    )
      return null;
    if (typeof payload.cleanupOutcome === "string")
      return classifyCancelCleanup(message, payload.cleanupOutcome);
    if (payload.errorCode || (payload.isError === true && !message))
      return null;
  }
  if (!requested) return null;
  // 未携带任何信息的回执不能证明已停止；普通异常则继续走原来的错误卡片。
  if (
    !message.trim() ||
    /\b(?:cancell?ed|cleanup|not in queue)\b/i.test(message) ||
    /^(?:aborterror:.*|aborted|unknown|interrupted\b.*)$/i.test(message.trim())
  )
    return classifyCancelCleanup(message);
  // “connection interrupted/aborted” 等网络错误不是引擎中止回执。
  const outcome = classifyCancelCleanup(message);
  return outcome === "unknown" || outcome === "interrupted" ? null : outcome;
}

export type PromptStamp = { draftKey: string; revision: number; text: string };

/** 返回值与撤销都只能写回原版本。改后又改回、输入法还未触发 input 也算新编辑。 */
export function promptUnchanged(
  expected: PromptStamp,
  current: PromptStamp,
  composing: boolean,
) {
  return (
    !composing &&
    expected.draftKey === current.draftKey &&
    expected.revision === current.revision &&
    expected.text === current.text
  );
}

/** 每次优化独占一个流。取消立即屏蔽迟到回填，IPC 只请求停止该流。 */
export function createPromptOptimizationRun(
  abortStream: (streamId: string) => Promise<boolean>,
) {
  const streamId = crypto.randomUUID();
  const controller = new AbortController();
  controller.signal.addEventListener(
    "abort",
    () => {
      void abortStream(streamId).catch(() => undefined);
    },
    { once: true },
  );
  return { streamId, controller };
}

/** 每次提交持有自己的执行 ID；取消与 ID 可任意顺序到达。abort 回执不是任务终态。 */
export function createDrawingRun(abort: (id: string) => Promise<unknown>) {
  let id = "";
  let requested = false;
  let sent = false;
  function flush() {
    if (!requested || !id || sent) return;
    sent = true;
    void abort(id).catch(() => undefined);
  }
  return {
    get cancelled() {
      return requested;
    },
    cancel() {
      requested = true;
      flush();
    },
    execution(value: string) {
      id ||= value.trim();
      flush();
    },
  };
}
