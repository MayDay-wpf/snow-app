import {
  parseLayoutJson,
  validateLayout,
  type ComfyLayout,
  type ComfyLayoutError,
  type ComfyLayoutItem,
} from "./comfyContract.ts";

type Size = { width: number; height: number };
type Box = ComfyLayoutItem["box"];
type DraftResult =
  | { layout: ComfyLayout; error: null }
  | {
      layout: null;
      error: ComfyLayoutError | { code: "json"; detail: string };
    };

/** null 表示未编辑 JSON；空字符串是用户输入，绝不能回退到旧画布。 */
export function resolveLayoutDraft(
  draft: ComfyLayout,
  jsonText: string | null,
  size: Size,
): DraftResult {
  let layout = draft;
  if (jsonText !== null) {
    const parsed = parseLayoutJson(jsonText);
    if (parsed.error) return { layout: null, error: parsed.error };
    layout = parsed.layout;
  }
  // 先校验原始尺寸，不能用当前画布覆盖错误后再校验。
  const error = validateLayout(layout, size);
  return error
    ? { layout: null, error }
    : { layout: { ...layout, ...size }, error: null };
}

type KeyInput = Pick<
  KeyboardEvent,
  | "key"
  | "keyCode"
  | "isComposing"
  | "defaultPrevented"
  | "ctrlKey"
  | "altKey"
  | "metaKey"
  | "shiftKey"
  | "repeat"
>;

export function layoutShortcut(
  event: KeyInput,
  editing: boolean,
  canEditBox: boolean,
): "close" | "delete" | { dx: number; dy: number } | null {
  if (
    editing ||
    event.defaultPrevented ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.ctrlKey ||
    event.altKey ||
    event.metaKey
  )
    return null;
  if (event.key === "Escape") return "close";
  if (!canEditBox) return null;
  const step = event.shiftKey ? 10 : 1;
  switch (event.key) {
    case "Delete":
      return event.repeat ? null : "delete";
    case "ArrowLeft":
      return { dx: -step, dy: 0 };
    case "ArrowRight":
      return { dx: step, dy: 0 };
    case "ArrowUp":
      return { dx: 0, dy: -step };
    case "ArrowDown":
      return { dx: 0, dy: step };
    default:
      return null;
  }
}

/** 约束位移而非四个端点，贴边时保持宽高。坐标框仍在输入非法值时不接管。 */
export function translateLayoutBox(
  box: Box,
  size: Size,
  dx: number,
  dy: number,
): Box {
  const [x1, y1, x2, y2] = box;
  if (
    x1 < 0 ||
    y1 < 0 ||
    x2 > size.width ||
    y2 > size.height ||
    x1 >= x2 ||
    y1 >= y2
  )
    return box;
  const x = Math.max(-x1, Math.min(dx, size.width - x2));
  const y = Math.max(-y1, Math.min(dy, size.height - y2));
  return x || y ? [x1 + x, y1 + y, x2 + x, y2 + y] : box;
}
