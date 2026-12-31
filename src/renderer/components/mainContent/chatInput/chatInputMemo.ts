import { inlineImageSrc } from "../chatMessages/utils/inlineImages";
import { getChipDisplayLabel, parseContentSegments } from "./fileTagUtils";

/** 折叠零宽字符与多余换行，保留原始换行。 */
const normalizeText = (text: string): string =>
  text
    .replace(/\u200B/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n");

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** 纯文本段转备忘录 HTML：转义并把换行转成 <br>。 */
const textToHtml = (text: string): string =>
  escapeHtml(normalizeText(text)).replace(/\n/g, "<br>");

/** 输入框内容 → 备忘录正文（HTML）：图片写为 <img>，其余片段折叠为可读文本；空内容返回空串。 */
export const buildMemoContentFromChatInput = (content: string): string => {
  const parts: string[] = [];
  for (const segment of parseContentSegments(content)) {
    if (segment.type === "text") {
      parts.push(
        textToHtml(
          segment.content
            .replace(/data:image\/[^;]+;base64,[^\s)]+/g, "[image]")
            .replace(/data:(?:video|audio)\/[^;]+;base64,[^\s)]+/g, "[media]"),
        ),
      );
      continue;
    }
    if (segment.type === "image") {
      const src = inlineImageSrc(segment.tag.dataUrl);
      if (src) {
        parts.push(
          `<img src="${escapeHtml(src)}" alt="${escapeHtml(segment.tag.name)}">`,
        );
        continue;
      }
    }
    parts.push(textToHtml(getChipDisplayLabel(segment)));
  }
  return parts
    .join("")
    .replace(/^(?:\s|<br>)+/, "")
    .replace(/(?:\s|<br>)+$/, "");
};

/** 备忘录正文（HTML / 纯文本）归一化为纯文本，用于重复判断；图片按 src 参与比较。 */
export const normalizeMemoText = (content: string): string => {
  const withBreaks = content
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li)>/gi, "\n")
    .replace(/<img\b[^>]*>/gi, (tag) => {
      const src = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
      return `[image:${src?.[1] ?? src?.[2] ?? ""}]`;
    })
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
