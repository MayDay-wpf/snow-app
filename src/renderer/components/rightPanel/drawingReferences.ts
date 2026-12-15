import type { ImageGenTaskContract } from "../sidebar/imagegenSettings/types";

/** 参考图条目（图库相对路径 image/... 或本地绝对路径 + MIME）。 */
export type DrawingRefImage = {
  path: string;
  mimeType: string;
  /** 仅当前草稿持有的已校验快照参考图；不参与工具参数序列化。 */
  snapshotSrc?: string;
};

/** 下标是角色身份；中间空槽显式保留，末尾未用的可选输入由契约补画。 */
export type DrawingReferenceSlots = (DrawingRefImage | null)[];

export function occupiedReferences(slots: DrawingReferenceSlots) {
  return slots.flatMap((image, index) => (image ? [{ index, image }] : []));
}

export function removeReferences(
  slots: DrawingReferenceSlots,
  workflow: boolean,
  remove: (image: DrawingRefImage, index: number) => boolean,
): DrawingReferenceSlots {
  if (!workflow) return slots.filter((image, i) => image && !remove(image, i));
  const next = slots.map((image, i) =>
    image && remove(image, i) ? null : image,
  );
  while (next.length && !next[next.length - 1]) next.pop();
  return next;
}

/** 工作流批量选图按空槽顺序整批接收，指定槽不能覆盖已有图或改投别的角色。 */
export function addReferences(
  slots: DrawingReferenceSlots,
  images: DrawingRefImage[],
  workflow: boolean,
  limit: number,
  target?: number,
) {
  const next = [...slots];
  let added = 0;
  let duplicate = false;
  let overLimit = false;
  if (workflow) {
    let index = target ?? 0;
    for (const image of images) {
      if (target === undefined || added) {
        while (index < limit && next[index]) index++;
      }
      if (
        !Number.isInteger(index) ||
        index < 0 ||
        index >= limit ||
        next[index]
      ) {
        return { slots, added: 0, duplicate: false, overLimit: true };
      }
      while (next.length < index) next.push(null);
      next[index++] = image;
      added++;
    }
  } else {
    // 云端保持紧凑列表、按路径去重，超限时只跳过多出的图片。
    const seen = new Set(slots.map((image) => image?.path));
    for (const image of images) {
      if (seen.has(image.path)) duplicate = true;
      else if (next.length >= limit) overLimit = true;
      else {
        seen.add(image.path);
        next.push(image);
        added++;
      }
    }
  }
  return { slots: added ? next : slots, added, duplicate, overLimit };
}

/** 工作流拖入的整组文件须全部可用。跳过无效项会让后图错占前槽。 */
export function validReferenceBatch(
  images: DrawingRefImage[],
  expected: number,
) {
  return (
    images.length === expected && images.every((image) => !!image.path.trim())
  );
}

/** 位置协议不支持跳槽；读图失败也必须整单中止，不能发送后面的角色。 */
export async function readDrawingReferences(
  slots: DrawingReferenceSlots,
  readLibrary: (path: string) => Promise<string | null | undefined>,
  stale: () => boolean,
) {
  const images: Array<{ path?: string; data?: string; mimeType: string }> = [];
  for (const ref of slots) {
    if (!ref) return null;
    if (ref.snapshotSrc || ref.path.startsWith("image/")) {
      // 快照已经过原生校验，提交与预览使用同一份字节；不按路径重新读取。
      const src = ref.snapshotSrc ?? (await readLibrary(ref.path));
      if (stale()) return null;
      const match = src && /^data:([^;]+);base64,(.+)$/s.exec(src);
      if (!match) return null;
      images.push({ data: match[2], mimeType: match[1] });
    } else {
      images.push({ path: ref.path, mimeType: ref.mimeType });
    }
  }
  return images;
}

/** 编辑器、粘贴识别和提交共用同一语法，原始 token 仍用于复制和光标定位。 */
export const IMAGE_PLACEHOLDER_RE = /\{\{\s*image\s+(\d+)\s*\}\}/gi;
type Syntax = "angle" | "none" | "bracket";

export function drawingImageSyntax(
  local: boolean,
  model: string,
  task?: ImageGenTaskContract,
): Syntax {
  if (!local) return "bracket";
  if (task?.profile) return task.profile.imageSyntax ?? "none";
  return /qwen/i.test(model) ? "angle" : "none";
}

/** none 仅传图，不向模型注入伪指令；引用越界仍拒绝。 */
export function resolveImagePlaceholders(
  prompt: string,
  refs: number | DrawingReferenceSlots,
  syntax: Syntax,
) {
  const unresolved: number[] = [];
  const expanded = prompt.replace(
    IMAGE_PLACEHOLDER_RE,
    (match, rawIndex: string) => {
      const n = Number(rawIndex);
      if (n >= 1 && (typeof refs === "number" ? n <= refs : refs[n - 1])) {
        if (syntax === "none") return "";
        return syntax === "angle" ? `<image${n}>` : `[Image ${n}]`;
      }
      unresolved.push(n);
      return match;
    },
  );
  return { expanded, unresolved };
}
