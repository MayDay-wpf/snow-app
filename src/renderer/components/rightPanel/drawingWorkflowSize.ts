import type { ImageGenTaskContract } from "../sidebar/imagegenSettings/types";
import {
  workflowDefault,
  type ComfyContract,
  type ComfyLayout,
  scaleLayout,
  parseLayoutJson,
  validateLayout,
} from "./comfyContract.ts";
type Size = { width: number; height: number };

export function readWorkflowSize(value?: string) {
  const match = /^([1-9]\d*)x([1-9]\d*)$/i.exec(value?.trim() ?? "");
  if (!match) return null;
  const width = Number(match[1]),
    height = Number(match[2]);
  return Number.isSafeInteger(width) && Number.isSafeInteger(height)
    ? { width, height }
    : null;
}

/** 新预设省略尺寸由后端默认值决定；老模型保持模型项、渠道、模板的顺序。 */
export function workflowDefaultSize(
  contract: ComfyContract | null,
  profile: ImageGenTaskContract["profile"],
  configured?: string,
) {
  const dimension = (key: string) =>
    workflowDefault(
      contract?.inputs.find((input) => input.name === key),
      profile,
    ).value;
  const inherited = readWorkflowSize(
    `${dimension("width")}x${dimension("height")}`,
  );
  const fallback = readWorkflowSize(configured);
  const dimensions =
    contract?.inputs.filter(
      (input) => input.name === "width" || input.name === "height",
    ) ?? [];
  const pinned = dimensions.some(
    (input) =>
      input.workbenchEditable === false ||
      input.defaultSource === "preset" ||
      profile?.defaults?.[input.name] !== undefined,
  );
  return pinned ? (inherited ?? fallback) : (fallback ?? inherited);
}

/** 始终由原始布局派生，反复切换尺寸不会把取整误差写回草稿。 */
export function layoutAtSize(layout: ComfyLayout, size: Size): ComfyLayout {
  if (layout.width === size.width && layout.height === size.height)
    return layout;
  const { width = size.width, height = size.height } = layout;
  if (width === size.width && height === size.height)
    return { ...layout, ...size };
  return scaleLayout(layout, { width, height }, size);
}

export function readLayoutDraft(raw: string, size: Size) {
  const { layout } = parseLayoutJson(raw);
  if (!layout?.width || !layout.height) return null;
  // 空模板只用于开始编辑。非空模板在原尺寸和目标尺寸均须合法。
  if (layout.items.length && validateLayout(layout)) return null;
  const draft = layoutAtSize(layout, size);
  return draft.items.length && validateLayout(draft, size) ? null : draft;
}
