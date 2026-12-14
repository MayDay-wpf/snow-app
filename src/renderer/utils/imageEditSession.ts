import { useSyncExternalStore } from "react";

export type ImageViewerCommentPin = {
  id: string;
  index: number;
  /** 归一化坐标 0..1 */
  x: number;
  y: number;
  text: string;
};

export type ActiveImageEditSession = {
  tabId: string;
  imageKey: string;
  alt?: string;
  canAiEdit: boolean;
};

let activeSession: ActiveImageEditSession | null = null;
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of listeners) {
    listener();
  }
};

export const setActiveImageEditSession = (
  session: ActiveImageEditSession | null,
): void => {
  if (
    activeSession?.tabId === session?.tabId &&
    activeSession?.imageKey === session?.imageKey &&
    activeSession?.canAiEdit === session?.canAiEdit
  ) {
    return;
  }
  activeSession = session;
  notify();
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const getSnapshot = (): ActiveImageEditSession | null => activeSession;

export const useActiveImageEditSession = (): ActiveImageEditSession | null =>
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

export type BuildImageEditPromptOptions = {
  instruction?: string;
  comments?: readonly ImageViewerCommentPin[];
  hasAnnotations?: boolean;
  hasEraseMask?: boolean;
  hasMaskAttachment?: boolean;
  removeBackground?: boolean;
  resizeRatio?: string;
  attachForEdit?: boolean;
};

export const IMAGE_EDIT_TOOL_DIRECTIVE =
  "请直接调用图像生成/编辑工具（如 imagegen-generate 或原生 image_generation）对附带的参考图执行图生图修改并返回结果，不要仅用文字回复。";

/**
 * 将图像编辑器中的标注、擦除遮罩、区域评论或快捷操作组装为清晰的结构化提示词，
 * 以便对话模型或生图模型准确理解修改意图。
 */
export const buildImageEditPrompt = (
  options: BuildImageEditPromptOptions,
): string => {
  const parts: string[] = [];
  if (options.removeBackground) {
    parts.push(
      "请移除这张图片的背景，保留主体并输出透明背景（如调用生图工具请设置 background=\"transparent\"、outputFormat=\"png\"）。",
    );
  }
  if (options.resizeRatio) {
    parts.push(
      `请将这张图片的画面比例/分辨率调整并重绘为 ${options.resizeRatio}，保持主体与构图连贯自然（如调用生图工具请设置 size="${options.resizeRatio}"）。`,
    );
  }
  if (options.hasEraseMask) {
    parts.push(
      options.hasMaskAttachment
        ? "请擦除并自然修复图中半透明紫色遮罩覆盖的区域，保持未遮罩区域一致，成图中不要残留任何遮罩颜色（第二张附带图片为精确蒙版 mask，如调用生图/编辑工具请传入附带参考图并按需传入 mask 参数）。"
        : "请擦除并自然修复图中半透明紫色遮罩覆盖的区域，保持未遮罩区域一致，成图中不要残留任何遮罩颜色。",
    );
  }
  if (options.hasAnnotations) {
    parts.push(
      "请参考附带参考图上的彩色手绘标注位置与标记进行对应局部修改，保持其余画面一致，并在成图中彻底去除标注线条。",
    );
  }
  const validComments = options.comments ?? [];
  if (validComments.length > 0) {
    const lines = validComments.map((c) => {
      const px = Math.round(c.x * 100);
      const py = Math.round(c.y * 100);
      const desc = c.text.trim()
        ? c.text.trim()
        : "请结合用户上下文重点调整或重绘此标记区域";
      return `- 标记 #${c.index}（位置 ${px}%, ${py}%）：${desc}`;
    });
    parts.push(`请按以下图片区域评论进行修改：\n${lines.join("\n")}`);
  }
  if (options.instruction?.trim()) {
    parts.push(options.instruction.trim());
  }
  if (parts.length === 0 && options.attachForEdit) {
    parts.push("请基于附带的参考图按用户的后续描述执行图生图修改。");
  }
  if (parts.length > 0) {
    parts.push(IMAGE_EDIT_TOOL_DIRECTIVE);
  }
  return parts.join("\n\n");
};

/**
 * 为图像编辑操作生成面向用户的简短标签，用于在输入框和消息气泡中替代冗长的内部工具指令。
 */
export const buildImageEditActionLabel = (
  options: BuildImageEditPromptOptions,
): string => {
  const labels: string[] = [];
  if (options.removeBackground) {
    labels.push("移除背景");
  }
  if (options.resizeRatio) {
    labels.push(`调整大小 ${options.resizeRatio}`);
  }
  if (options.hasEraseMask) {
    labels.push("擦除修复");
  }
  if (options.hasAnnotations) {
    labels.push("标注修改");
  }
  const commentCount = options.comments?.length ?? 0;
  if (commentCount > 0) {
    labels.push(commentCount === 1 ? "区域评论" : `区域评论 (${commentCount})`);
  }
  return labels.length > 0 ? labels.join(" · ") : "图像编辑";
};

/**
 * 提取用户可见的修改说明文本（区域评论内容与手写描述），避免暴露内部坐标与工具调用指令。
 */
export const buildImageEditVisibleText = (
  options: BuildImageEditPromptOptions,
): string => {
  const parts: string[] = [];
  const validComments = (options.comments ?? []).filter((c) => c.text.trim());
  if (validComments.length === 1) {
    parts.push(validComments[0].text.trim());
  } else if (validComments.length > 1) {
    parts.push(
      validComments.map((c) => `#${c.index} ${c.text.trim()}`).join("；"),
    );
  }
  if (options.instruction?.trim()) {
    parts.push(options.instruction.trim());
  }
  return parts.join(" ").trim();
};

const DEFAULT_PIN_COMMENT_PLACEHOLDER =
  "请结合用户上下文重点调整或重绘此标记区域";

/**
 * 兼容旧版未包裹 @@command:...@@ 的纯文本图像编辑消息：仅当包含精确工具指令尾句时才解析，
 * 还原为简短动作标签与用户可见说明，避免历史气泡继续露出内部提示词。
 */
export const parseLegacyImageEditText = (
  text: string,
): { label: string; visibleText: string } | null => {
  if (!text.includes(IMAGE_EDIT_TOOL_DIRECTIVE)) {
    return null;
  }
  const paragraphs = text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p && p !== IMAGE_EDIT_TOOL_DIRECTIVE);

  const labels: string[] = [];
  const visibleParts: string[] = [];

  for (const para of paragraphs) {
    if (para.startsWith("请移除这张图片的背景")) {
      labels.push("移除背景");
      continue;
    }
    const resizeMatch = para.match(
      /^请将这张图片的画面比例\/分辨率调整并重绘为\s+([^\s。，（(]+)/,
    );
    if (resizeMatch?.[1]) {
      labels.push(`调整大小 ${resizeMatch[1]}`);
      continue;
    }
    if (para.startsWith("请擦除并自然修复图中半透明紫色遮罩")) {
      labels.push("擦除修复");
      continue;
    }
    if (
      para.startsWith("请参考图上的彩色手绘标注") ||
      para.startsWith("请参考附带参考图上的彩色手绘标注")
    ) {
      labels.push("标注修改");
      continue;
    }
    if (para.startsWith("请按以下图片区域评论进行修改：")) {
      const commentItems: Array<{ idx: string; body: string }> = [];
      let commentCount = 0;
      for (const line of para.split(/\r?\n/).slice(1)) {
        const m = line.match(
          /^- 标记 #(\d+)（位置 \d+%, \d+%）：(.*)$/,
        );
        if (!m) continue;
        commentCount += 1;
        const body = m[2].trim();
        if (body && body !== DEFAULT_PIN_COMMENT_PLACEHOLDER) {
          commentItems.push({ idx: m[1], body });
        }
      }
      if (commentCount > 0) {
        labels.push(
          commentCount === 1 ? "区域评论" : `区域评论 (${commentCount})`,
        );
      } else {
        labels.push("区域评论");
      }
      if (commentItems.length === 1) {
        visibleParts.push(commentItems[0].body);
      } else if (commentItems.length > 1) {
        visibleParts.push(
          commentItems.map((item) => `#${item.idx} ${item.body}`).join("；"),
        );
      }
      continue;
    }
    if (para.startsWith("请基于附带的参考图按用户的后续描述执行图生图修改")) {
      continue;
    }
    visibleParts.push(para);
  }

  return {
    label: labels.length > 0 ? labels.join(" · ") : "图像编辑",
    visibleText: visibleParts.join(" ").trim(),
  };
};
