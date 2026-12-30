import { getChipDisplayLabel, parseContentSegments } from "./fileTagUtils";

/** 输入框编码内容折叠为可读文本，保留原始换行。 */
const buildMemoText = (content: string): string => {
  const parts: string[] = [];
  for (const segment of parseContentSegments(content)) {
    if (segment.type === "text") {
      parts.push(
        segment.content
          .replace(/data:image\/[^;]+;base64,[^\s)]+/g, "[image]")
          .replace(/data:(?:video|audio)\/[^;]+;base64,[^\s)]+/g, "[media]"),
      );
    } else {
      parts.push(getChipDisplayLabel(segment));
    }
  }
  return parts
    .join("")
    .replace(/\u200B/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
};

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** 输入框内容 → 备忘录正文（HTML，保留换行）；空内容返回空串。 */
export const buildMemoContentFromChatInput = (content: string): string => {
  const text = buildMemoText(content);
  return text ? escapeHtml(text).replace(/\n/g, "<br>") : "";
};

/** 备忘录正文（HTML / 纯文本）归一化为纯文本，用于重复判断。 */
export const normalizeMemoText = (content: string): string => {
  const withBreaks = content
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li)>/gi, "\n")
    .replace(/<[^>]*>/g, "");
  const holder = document.createElement("textarea");
  holder.innerHTML = withBreaks;
  return holder.value
    .replace(/\u200B/g, "")
    .replace(/\s+/g, " ")
    .trim();
};

/** 项目下是否已存在内容相同的备忘录（任何状态都算）。 */
export const hasDuplicateMemo = async (
  directoryId: string,
  content: string,
): Promise<boolean> => {
  const target = normalizeMemoText(content);
  if (!target) return false;
  const pageSize = 200;
  let offset = 0;
  for (;;) {
    const page = await window.snow.listMemos(directoryId, pageSize, offset);
    if (page.items.some((memo) => normalizeMemoText(memo.content) === target)) {
      return true;
    }
    if (!page.hasMore || page.items.length === 0) {
      return false;
    }
    offset += page.items.length;
  }
};
