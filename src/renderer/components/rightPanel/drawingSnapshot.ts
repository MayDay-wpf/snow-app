import type { DrawingWorkflow } from "./useDrawingWorkflow";
import { drawingJson, parseDrawingJson } from "./drawingJson.ts";
import {
  matchesComfySchema,
  workflowInputIssue,
  coerceScalarValue,
  workflowSeedValue,
  parseLayoutJson,
  type ComfyLayout,
} from "./comfyContract.ts";
import { readWorkflowSize } from "./drawingWorkflowSize.ts";
import type { DrawingRefImage } from "./DrawingRefStrip";

const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const nonblank = (v: unknown): v is string =>
  typeof v === "string" && !!v.trim();
export function parseDrawingSnapshot(raw: string) {
  const data = parseDrawingJson(raw);
  if (
    !object(data) ||
    !nonblank(data.snapshotId) ||
    !nonblank(data.channelId) ||
    !nonblank(data.model) ||
    !nonblank(data.workflowHash) ||
    typeof data.prompt !== "string"
  )
    throw Error("noSnapshot");
  return data;
}

/** 预览只使用原生按图库关联读回的参考图，不把快照中的路径交给通用文件读取器。 */
export function snapshotPreviews(
  images: DrawingRefImage[],
  urls: string[],
): DrawingRefImage[] {
  if (!Array.isArray(urls) || urls.length !== images.length)
    throw Error("snapshotImage");
  return images.map((image, index) => {
    const src = urls[index];
    const prefix = `data:${image.mimeType};base64,`;
    if (
      typeof src !== "string" ||
      !/^image\/(png|jpeg|gif|webp|bmp)$/.test(image.mimeType) ||
      !src.startsWith(prefix) ||
      src.length === prefix.length
    )
      throw Error("snapshotImage");
    return { ...image, snapshotSrc: src };
  });
}

type Target = Pick<
  DrawingWorkflow,
  | "local"
  | "isComfyEntry"
  | "selectedEntry"
  | "task"
  | "contract"
  | "comfyControls"
  | "comfySizeOptions"
  | "defaultSize"
>;
export function restoreDrawingDraft(
  data: ReturnType<typeof parseDrawingSnapshot>,
  target: Target,
) {
  const {
    isComfyEntry,
    selectedEntry: entry,
    task,
    contract,
    comfyControls: controls,
    comfySizeOptions,
    defaultSize,
  } = target;
  const profile = task?.profile;
  if (
    !target.local ||
    !isComfyEntry ||
    !entry ||
    !profile ||
    !controls ||
    !contract ||
    data.channelId !== entry.channelId ||
    data.model !== entry.id ||
    data.workflowHash !== contract.workflowHash ||
    data.workflowHash !== profile.workflowHash ||
    data.profileRevision !== profile.revision ||
    (data.profileId != null && data.profileId !== entry.item?.id)
  )
    throw Error("wrongPreset");
  // 入口参与执行指纹计算。旧快照只能沿用原指纹，由原生在提交时复核。
  const executionHash = data.workbenchExecutionHash ?? data.executionHash;
  if (!nonblank(executionHash)) throw Error("missingExecutionHash");
  if (contract.executionHash && contract.executionHash !== executionHash)
    throw Error("wrongPreset");
  const images: DrawingRefImage[] = [];
  if (data.images != null) {
    if (
      !Array.isArray(data.images) ||
      data.images.length > controls.roles.length
    )
      throw Error("snapshotImage");
    // 同一文件可分别承担不同角色，不能去重、截断、排序或跳过失效路径。
    for (const image of data.images) {
      if (
        !object(image) ||
        !nonblank(image.path) ||
        !nonblank(image.mimeType) ||
        !image.mimeType.startsWith("image/") ||
        !/^(?:image\/|upload\/|[A-Za-z]:[\\/]|\/(?!\/))/.test(image.path) ||
        /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(image.path)
      )
        throw Error("snapshotImage");
      images.push({ path: image.path, mimeType: image.mimeType });
    }
  }
  const promptWritable = controls.visible.has("prompt");
  const issue = workflowInputIssue({
    blocked: false,
    upscale: task.operation === "upscale",
    promptWritable,
    referenceCount: images.length,
    ready: true,
    task,
    writableRoles: controls.roles,
    imageSlots: controls.imageSlots,
  });
  if (issue)
    throw Error(issue === "locked" ? "snapshotInput" : "snapshotImage");
  const check = (name: string, value: unknown) => {
    const field = controls.visible.get(name);
    if (!field || !matchesComfySchema(value, field.schema ?? {}))
      throw Error("snapshotInput");
  };
  // 原请求中显式设置但当前表单无法重放的字段不能静默回退到预设默认值。
  // 不代替用户越权写入，也不把不完整的恢复结果当作原运行。
  const params = data.params ?? {};
  const editable = new Set(controls.scalars.map((field) => field.name));
  if (controls.layout?.structure === "moss") editable.add(controls.layout.name);
  if (
    !object(params) ||
    Object.keys(params).some((name) => !editable.has(name)) ||
    (!promptWritable && nonblank(data.prompt)) ||
    (!controls.negativeWritable && nonblank(data.negativePrompt)) ||
    (!controls.visible.has("seed") && data.seed != null) ||
    (!controls.sizeWritable && data.size != null)
  )
    throw Error("snapshotInput");
  const prompt =
    promptWritable && typeof data.prompt === "string" ? data.prompt : "";
  if (prompt) check("prompt", prompt);
  let negative = "",
    seed = "",
    size = "";
  if (controls.negativeWritable && data.negativePrompt != null) {
    if (typeof data.negativePrompt !== "string") throw Error("snapshotInput");
    negative = data.negativePrompt;
    if (negative) check("negative", negative);
  }
  if (controls.visible.has("seed") && data.seed != null) {
    if (!["string", "number", "bigint"].includes(typeof data.seed))
      throw Error("snapshotInput");
    seed = String(data.seed);
    const { value } = workflowSeedValue(seed);
    if (value === undefined) throw Error("snapshotInput");
    check("seed", value);
  }
  if (controls.sizeWritable && data.size != null) {
    if (typeof data.size !== "string") throw Error("snapshotInput");
    size = data.size.toLowerCase();
    const dim = readWorkflowSize(size);
    if (!dim || (comfySizeOptions.length && !comfySizeOptions.includes(size)))
      throw Error("snapshotInput");
    check("width", dim.width);
    check("height", dim.height);
  }
  const values: Record<string, string> = {};
  for (const field of controls.scalars) {
    if (!Object.hasOwn(params, field.name)) continue;
    const value = params[field.name];
    const token =
      field.kind === "enum"
        ? field.options?.[field.schema.enum?.indexOf(value) ?? -1]
        : typeof value === "string"
          ? value
          : drawingJson(value);
    if (
      token === undefined ||
      drawingJson(coerceScalarValue(field, token).value) !== drawingJson(value)
    )
      throw Error("snapshotInput");
    values[field.name] = token;
  }
  let layout: ComfyLayout | null = null;
  if (
    controls.layout?.structure === "moss" &&
    Object.hasOwn(params, controls.layout.name)
  ) {
    const canvas = readWorkflowSize(size) ?? defaultSize;
    if (!canvas) throw Error("snapshotInput");
    // 旧文字框可能只有 text；允许还原并编辑，实际提交仍走完整 MOSS 校验。
    const parsed = parseLayoutJson(
      drawingJson(params[controls.layout.name]),
      canvas,
    );
    if (!parsed.layout) throw Error("snapshotInput");
    layout = { ...canvas, ...parsed.layout };
  }
  return {
    prompt,
    negative,
    seed,
    size,
    images,
    values,
    layout,
    executionHash,
  };
}
