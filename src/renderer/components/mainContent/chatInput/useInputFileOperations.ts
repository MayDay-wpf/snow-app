import { FilePlus, FolderPlus } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { RefObject } from "react";
import { useI18n } from "../../../i18n";
import { subscribeChatInputInsert } from "../../../utils/chatInputInsertBus";
import { libraryMediaUrl, pluginMediaUrl } from "../../../utils/pluginMediaUrl";
import {
  buildKeyframeImageName,
  extractVideoKeyframes,
} from "../../../utils/videoKeyframeExtractor";

const escapeHtmlText = (text: string): string =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
import {
  MAX_INLINE_MEDIA_BYTES,
  classifyMediaKindFromPath,
  getMediaMimeTypeFromPath,
} from "../../../../shared/nativeTools";
import {
  INSERT_ELEMENT_TAG_EVENT,
  INSERT_FILE_TAGS_EVENT,
  INSERT_QUOTE_TAG_EVENT,
  INSERT_SELECTION_TAG_EVENT,
  buildSegmentsHtml,
  buildTextSnippetSummary,
  createChipHtml,
  createElementChipHtml,
  createFileSelectionChipHtml,
  createImageChipHtml,
  createMediaChipHtml,
  createMentionChipHtml,
  createQuoteChipHtml,
  createSelectionChipHtml,
  createTextSnippetChipHtml,
  createWebTagChipHtml,
  insertHtmlAtSelection,
  isEditableContentEmpty,
  parseContentSegments,
  readEditableContent,
  renumberImageChips as renumberImageChipsFn,
  type ElementTag,
  type FileSelectionTag,
  type FileTag,
  type ImageTag,
  type MediaTag,
  type MentionTag,
  type QuoteTag,
  type SelectionTag,
  type TextSnippetTag,
  type WebTag,
} from "./fileTagUtils";
import { TEXT_SNIPPET_THRESHOLD } from "./constants";
import { attachEditableHistory, getEditableHistory } from "./editableHistory";
import { captureSelectionIn, placeSelectionAt } from "./dropCaret";
import { type PlusMenuSection } from "./PlusMenu";
import {
  TERMINAL_INSERT_TEXT_EVENT,
  type TerminalInsertTextPayload,
} from "../../rightPanel/terminal/terminalMonitor";
import {
  WEB_SNAPSHOT_REQUEST_EVENT,
  WEB_SNAPSHOT_RESULT_EVENT,
  WEB_SNAPSHOT_TIMEOUT_MS,
  nextSnapshotRequestId,
  type WebSnapshotRequest,
  type WebSnapshotResult,
} from "../../rightPanel/browserSnapshotEvents";

type UseInputFileOperationsOptions = {
  textareaRef: RefObject<HTMLDivElement | null>;
  handleChange: (content: string) => void;
};

export type InputFileOperationsResult = {
  syncContent: () => void;
  insertFileTag: (tag: MentionTag) => void;
  insertFileTags: (tags: (MentionTag | FileSelectionTag)[]) => void;
  insertElementTag: (tag: ElementTag) => void;
  insertImageFromFile: (file: File) => void;
  insertImageFiles: (files: File[], target?: Range | null) => void;
  insertExternalFiles: (files: File[], target?: Range | null) => void;
  insertDroppedPlainText: (text: string) => void;
  insertWebTag: (tag: WebTag) => void;
  handleSelectFiles: () => Promise<void>;
  handleSelectFolders: () => Promise<void>;
  plusMenuSections: PlusMenuSection[];
  mediaError: string | null;
  clearMediaError: () => void;
  mediaNotice: string | null;
  clearMediaNotice: () => void;
  extractingVideoKeyframes: boolean;
  convertMediaToKeyframes: () => Promise<void>;
};

const findWebChipByUrl = (
  root: HTMLElement,
  url: string,
  instanceId: string,
  title?: string,
): HTMLElement | null => {
  const chips = root.querySelectorAll<HTMLElement>("[data-web-tag='true']");
  let fallback: HTMLElement | null = null;
  let exact: HTMLElement | null = null;
  for (const chip of chips) {
    try {
      const data = JSON.parse(chip.dataset.webData || "{}") as Partial<WebTag>;
      if (data.url !== url || data.instanceId !== instanceId) {
        continue;
      }
      fallback = chip;
      if (title && data.title === title) {
        exact = chip;
      }
    } catch {
      // Ignore malformed chip data
    }
  }
  return exact ?? fallback;
};

const readImageChipHtml = (file: File): Promise<string | null> =>
  new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === "string" ? reader.result : "";
      if (!dataUrl) {
        resolve(null);
        return;
      }
      const mimeMatch = file.type.match(/^image\/([a-z]+)$/);
      const imageTag: ImageTag = {
        name: `image.${mimeMatch ? mimeMatch[1] : "png"}`,
        dataUrl,
      };
      resolve(createImageChipHtml(imageTag));
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });

const readMediaChipHtml = (
  file: File,
  onTooLarge: () => void,
): Promise<string | null> => {
  if (file.size > MAX_INLINE_MEDIA_BYTES) {
    onTooLarge();
    return Promise.resolve(null);
  }
  const kind =
    classifyMediaKindFromPath(file.name) ??
    (file.type.startsWith("audio/") ? "audio" : "video");
  const mimeType =
    (file.type && file.type.trim()) ||
    getMediaMimeTypeFromPath(file.name) ||
    undefined;
  const fallbackName = `${kind}.${kind === "audio" ? "mp3" : "mp4"}`;
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === "string" ? reader.result : "";
      if (!dataUrl) {
        resolve(null);
        return;
      }
      const mediaTag: MediaTag = {
        kind,
        name: file.name || fallbackName,
        source: dataUrl,
        ...(mimeType ? { mimeType } : {}),
      };
      resolve(createMediaChipHtml(mediaTag));
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
};

export const useInputFileOperations = ({
  textareaRef,
  handleChange,
}: UseInputFileOperationsOptions): InputFileOperationsResult => {
  const { t } = useI18n();
  const [mediaError, setMediaError] = useState<string | null>(null);
  const clearMediaError = useCallback(() => setMediaError(null), []);
  const [mediaNotice, setMediaNotice] = useState<string | null>(null);
  const clearMediaNotice = useCallback(() => setMediaNotice(null), []);
  const [extractingVideoKeyframes, setExtractingVideoKeyframes] =
    useState(false);

  const extractLargeVideoToChipsHtml = useCallback(
    async (
      src: string,
      fileName: string,
      revokeAfter = false,
    ): Promise<string | null> => {
      setExtractingVideoKeyframes(true);
      setMediaError(null);
      setMediaNotice(
        t("chatInput.media.extractingKeyframes", {
          defaultValue: "Sampling timestamped keyframes for large video...",
        }),
      );
      try {
        const result = await extractVideoKeyframes({ src, fileName });
        const chips = result.frames.map((frame) =>
          createImageChipHtml({
            name: buildKeyframeImageName(fileName, frame.timestampLabel),
            dataUrl: frame.dataUrl,
          }),
        );
        setMediaNotice(
          t("chatInput.media.keyframesExtracted", {
            defaultValue: "Converted video into {{count}} timestamped keyframe(s).",
            values: { count: result.frames.length },
          }),
        );
        return [escapeHtmlText(result.caption), ...chips].join(" ");
      } catch {
        setMediaNotice(null);
        setMediaError(t("chatInput.media.keyframeFailed", {
          defaultValue: "Unable to sample keyframes from this video.",
        }));
        return null;
      } finally {
        if (revokeAfter) {
          URL.revokeObjectURL(src);
        }
        setExtractingVideoKeyframes(false);
      }
    },
    [t],
  );
  const pendingWebSnapshotRef = useRef<
    Map<number, { url: string; instanceId: string; title?: string }>
  >(new Map());
  // 记住编辑区最后一次有效光标位置：焦点被浏览器元素选择器/终端等
  // 外部交互夺走后，外部事件插入 chip 前需还原到此位置，否则
  // focus() 会把光标钉在行首，chip 永远插到输入框开头。
  const lastCaretRangeRef = useRef<Range | null>(null);

  useEffect(() => {
    const updateLastCaret = (): void => {
      const el = textareaRef.current;
      const selection = window.getSelection();
      if (!el || !selection || selection.rangeCount === 0) {
        return;
      }
      const range = selection.getRangeAt(0);
      if (el.contains(range.commonAncestorContainer)) {
        lastCaretRangeRef.current = range.cloneRange();
      }
    };
    document.addEventListener("selectionchange", updateLastCaret);
    return () =>
      document.removeEventListener("selectionchange", updateLastCaret);
  }, [textareaRef]);

  // 外部插入前优先还原最后记住的光标。不能先看当前选区再决定是否
  // 还原：focus() 后 Chromium 会在行首新建一个光标，该"新"选区也
  // 在编辑区内，若据此早退就会退回行首插入的老毛病。
  // selectionchange 会实时同步 saved range，因此直接覆盖是安全的。
  const restoreCaret = useCallback((): void => {
    const selection = window.getSelection();
    const saved = lastCaretRangeRef.current;
    if (!selection || !saved) {
      return;
    }
    if (!saved.startContainer.isConnected || !saved.endContainer.isConnected) {
      return;
    }
    selection.removeAllRanges();
    selection.addRange(saved);
  }, []);

  const renumberImageChips = useCallback(() => {
    const el = textareaRef.current;
    if (el) {
      renumberImageChipsFn(el);
    }
  }, [textareaRef]);

  // 所有内容变化都经 syncContent，在此统一记入撤销栈
  const syncContent = useCallback(() => {
    if (textareaRef.current) {
      renumberImageChips();
      const content = readEditableContent(textareaRef.current);
      handleChange(content);
      textareaRef.current.dataset.empty = isEditableContentEmpty(content)
        ? "true"
        : "false";
      getEditableHistory(textareaRef.current)?.record(content);
    }
  }, [handleChange, renumberImageChips, textareaRef]);

  const syncContentRef = useRef(syncContent);
  useLayoutEffect(() => {
    syncContentRef.current = syncContent;
  }, [syncContent]);

  // layout 阶段挂载，早于草稿恢复等 effect，保证基线为初始内容
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) {
      return;
    }
    return attachEditableHistory(el, {
      readContent: readEditableContent,
      onRestore: () => syncContentRef.current(),
    });
  }, [textareaRef]);

  const insertFileTag = useCallback(
    (tag: MentionTag) => {
      if (textareaRef.current) {
        textareaRef.current.focus();
      }
      insertHtmlAtSelection(createMentionChipHtml(tag));
      syncContent();
    },
    [syncContent, textareaRef],
  );

  const insertFileTags = useCallback(
    (tags: (MentionTag | FileSelectionTag)[]) => {
      if (textareaRef.current) {
        textareaRef.current.focus();
      }
      insertHtmlAtSelection(
        tags
          .map((tag) => {
            if ("content" in tag) {
              return createFileSelectionChipHtml(tag);
            }
            return createMentionChipHtml(tag);
          })
          .join(" "),
      );
      syncContent();
    },
    [syncContent, textareaRef],
  );

  const insertElementTag = useCallback(
    (tag: ElementTag) => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        restoreCaret();
      }
      insertHtmlAtSelection(createElementChipHtml(tag));
      syncContent();
    },
    [restoreCaret, syncContent, textareaRef],
  );

  const insertQuoteTag = useCallback(
    (tag: QuoteTag) => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        restoreCaret();
      }
      insertHtmlAtSelection(createQuoteChipHtml(tag));
      syncContent();
    },
    [restoreCaret, syncContent, textareaRef],
  );

  const insertSelectionTag = useCallback(
    (tag: SelectionTag) => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        restoreCaret();
      }
      insertHtmlAtSelection(createSelectionChipHtml(tag));
      syncContent();
    },
    [restoreCaret, syncContent, textareaRef],
  );

  useEffect(() => {
    const onInsertText = (event: Event): void => {
      const detail = (event as CustomEvent<TerminalInsertTextPayload>).detail;
      if (!detail?.text || !textareaRef.current) {
        return;
      }
      textareaRef.current.focus();
      restoreCaret();
      const tag: TextSnippetTag = {
        content: detail.text,
        summary: buildTextSnippetSummary(detail.text, 36),
        charCount: detail.text.length,
      };
      insertHtmlAtSelection(createTextSnippetChipHtml(tag));
      syncContent();
    };
    window.addEventListener(TERMINAL_INSERT_TEXT_EVENT, onInsertText);
    return () =>
      window.removeEventListener(TERMINAL_INSERT_TEXT_EVENT, onInsertText);
  }, [restoreCaret, syncContent, textareaRef]);

  // 独立浏览器窗口「发送给 Agent」：文本片段经主进程转发到主窗口输入框，
  // 与终端「发送到输入框」共用同一种 text snippet chip。
  useEffect(() => {
    return window.snow.onChatTextInserted((payload) => {
      const text = payload.text.trim();
      if (!text || !textareaRef.current) {
        return;
      }
      textareaRef.current.focus();
      restoreCaret();
      const tag: TextSnippetTag = {
        content: text,
        summary: buildTextSnippetSummary(text, 36),
        charCount: text.length,
      };
      insertHtmlAtSelection(createTextSnippetChipHtml(tag));
      syncContent();
    });
  }, [restoreCaret, syncContent, textareaRef]);

  useEffect(() => {
    const handleInsertElementTag = (event: Event): void => {
      const tag = (event as CustomEvent<ElementTag>).detail;
      if (tag) {
        insertElementTag(tag);
      }
    };
    window.addEventListener(INSERT_ELEMENT_TAG_EVENT, handleInsertElementTag);
    return () => {
      window.removeEventListener(
        INSERT_ELEMENT_TAG_EVENT,
        handleInsertElementTag,
      );
    };
  }, [insertElementTag]);

  useEffect(() => {
    const handleInsertQuoteTag = (event: Event): void => {
      const tag = (event as CustomEvent<QuoteTag>).detail;
      if (tag) {
        insertQuoteTag(tag);
      }
    };
    window.addEventListener(INSERT_QUOTE_TAG_EVENT, handleInsertQuoteTag);
    return () => {
      window.removeEventListener(INSERT_QUOTE_TAG_EVENT, handleInsertQuoteTag);
    };
  }, [insertQuoteTag]);

  // Office 编辑器右键菜单「添加到输入框」：文档里选中的内容编码为 selection chip。
  useEffect(() => {
    const handleInsertSelectionTag = (event: Event): void => {
      const tag = (event as CustomEvent<SelectionTag>).detail;
      if (tag) {
        insertSelectionTag(tag);
      }
    };
    window.addEventListener(INSERT_SELECTION_TAG_EVENT, handleInsertSelectionTag);
    return () => {
      window.removeEventListener(
        INSERT_SELECTION_TAG_EVENT,
        handleInsertSelectionTag,
      );
    };
  }, [insertSelectionTag]);

  // 资源管理器 / 文件查看器右键菜单「添加到输入框」「添加到会话」：与拖拽条目
  // 到输入框走同一条插入路径（insertFileTags），因此 chip 形态与后续序列化完全一致。
  useEffect(() => {
    const handleInsertFileTags = (event: Event): void => {
      const detail = (event as CustomEvent<(FileTag | FileSelectionTag)[]>)
        .detail;
      const tags = Array.isArray(detail)
        ? detail.filter(
            (tag) =>
              tag &&
              typeof tag.path === "string" &&
              typeof tag.name === "string",
          )
        : [];
      if (tags.length === 0) {
        return;
      }
      textareaRef.current?.focus();
      restoreCaret();
      insertFileTags(tags);
    };
    window.addEventListener(INSERT_FILE_TAGS_EVENT, handleInsertFileTags);
    return () => {
      window.removeEventListener(INSERT_FILE_TAGS_EVENT, handleInsertFileTags);
    };
  }, [insertFileTags, restoreCaret, textareaRef]);

  useEffect(() => {
    const insertChips = (parts: string[]): void => {
      if (parts.length === 0) return;
      textareaRef.current?.focus();
      restoreCaret();
      const el = textareaRef.current;
      const html = parts.join(" ");
      if (!el || !html) return;
      const anchor =
        captureSelectionIn(el) ?? lastCaretRangeRef.current?.cloneRange() ?? null;
      placeSelectionAt(el, anchor);
      insertHtmlAtSelection(html);
      syncContent();
    };

    return subscribeChatInputInsert({
      onImages: (images, prefixText) => {
        const chips = images.map((item) =>
          createImageChipHtml({ name: item.name, dataUrl: item.dataUrl }),
        );
        if (prefixText) {
          chips.unshift(buildSegmentsHtml(parseContentSegments(prefixText)));
        }
        insertChips(chips);
      },
      onMedia: (media) => {
        insertChips(
          media.map((item) =>
            createMediaChipHtml({
              kind: item.kind,
              name: item.name,
              source: item.source,
              ...(item.mimeType ? { mimeType: item.mimeType } : {}),
            }),
          ),
        );
      },
    });
  }, [restoreCaret, syncContent, textareaRef]);

  useEffect(() => {
    return window.snow.onElementTagInserted((tag) => {
      insertElementTag({
        url: tag.url,
        tag: tag.tag,
        label: tag.label,
        text: tag.text,
        note: tag.note,
        domTree: tag.domTree,
      });
    });
  }, [insertElementTag]);

  useEffect(() => {
    const handleSnapshotResult = (event: Event): void => {
      const detail = (event as CustomEvent<WebSnapshotResult>).detail;
      if (!detail || typeof detail.requestId !== "number") {
        return;
      }
      const pending = pendingWebSnapshotRef.current.get(detail.requestId);
      if (!pending) {
        return;
      }
      pendingWebSnapshotRef.current.delete(detail.requestId);
      const snapshot = detail.snapshot;
      if (!snapshot) {
        return;
      }
      const el = textareaRef.current;
      if (!el) {
        return;
      }
      const webChip = findWebChipByUrl(
        el,
        pending.url,
        pending.instanceId,
        pending.title,
      );
      if (!webChip) {
        return;
      }
      try {
        const prev = JSON.parse(
          webChip.dataset.webData || "{}",
        ) as Partial<WebTag>;
        webChip.dataset.webData = JSON.stringify({
          url: typeof prev.url === "string" ? prev.url : pending.url,
          title: typeof prev.title === "string" ? prev.title : pending.title,
          instanceId: prev.instanceId,
          text: snapshot.text || undefined,
          elementText: snapshot.elementText,
          elementSelector: snapshot.elementSelector,
        });
      } catch {
        // Ignore malformed chip data
      }
      if (snapshot.screenshotDataUrl) {
        const imageTag: ImageTag = {
          name: "page-snapshot.png",
          dataUrl: snapshot.screenshotDataUrl,
        };
        webChip.insertAdjacentHTML("afterend", createImageChipHtml(imageTag));
        const inserted = webChip.nextElementSibling;
        if (inserted) {
          inserted.after(document.createTextNode(" "));
        }
      }
      // 异步快照补全不是用户操作，并入网页引用插入那一步
      getEditableHistory(el)?.amendNext();
      syncContent();
    };
    window.addEventListener(WEB_SNAPSHOT_RESULT_EVENT, handleSnapshotResult);
    return () => {
      window.removeEventListener(
        WEB_SNAPSHOT_RESULT_EVENT,
        handleSnapshotResult,
      );
    };
  }, [syncContent, textareaRef]);

  // 异步插入的落点：显式传入的拖放位置优先，否则取调用时的光标
  const captureAnchor = useCallback(
    (target?: Range | null): Range | null =>
      target ??
      captureSelectionIn(textareaRef.current) ??
      lastCaretRangeRef.current?.cloneRange() ??
      null,
    [textareaRef],
  );

  // 多段 chip 按原顺序一次插入到落点，撤销栈只记一步
  const insertChipsAt = useCallback(
    (parts: (string | null)[], anchor: Range | null) => {
      const el = textareaRef.current;
      const html = parts.filter((part): part is string => !!part).join(" ");
      if (!el || !html) {
        return;
      }
      placeSelectionAt(el, anchor);
      insertHtmlAtSelection(html);
      syncContent();
    },
    [syncContent, textareaRef],
  );

  const insertImageFiles = useCallback(
    (files: File[], target?: Range | null) => {
      if (files.length === 0) {
        return;
      }
      const anchor = captureAnchor(target);
      void Promise.all(files.map(readImageChipHtml)).then((parts) => {
        insertChipsAt(parts, anchor);
      });
    },
    [captureAnchor, insertChipsAt],
  );

  const insertImageFromFile = useCallback(
    (file: File) => {
      insertImageFiles([file]);
    },
    [insertImageFiles],
  );

  const insertExternalFiles = useCallback(
    (files: File[], target?: Range | null) => {
      if (!files || files.length === 0) {
        return;
      }
      const anchor = captureAnchor(target);
      void window.snow
        .resolveDroppedFiles(files)
        .then((entries) => {
          if (entries.length === 0) {
            return Promise.all(
              files.map((file): Promise<string | null> => {
                if (file.type.startsWith("image/")) {
                  return readImageChipHtml(file);
                }
                const isMedia =
                  classifyMediaKindFromPath(file.name) !== null ||
                  file.type.startsWith("video/") ||
                  file.type.startsWith("audio/");
                if (isMedia) {
                  const kind =
                    classifyMediaKindFromPath(file.name) ??
                    (file.type.startsWith("audio/") ? "audio" : "video");
                  if (kind === "video" && file.size > MAX_INLINE_MEDIA_BYTES) {
                    const objUrl = URL.createObjectURL(file);
                    return extractLargeVideoToChipsHtml(
                      objUrl,
                      file.name || "video.mp4",
                      true,
                    );
                  }
                  return readMediaChipHtml(file, () =>
                    setMediaError(t("chatInput.media.tooLarge")),
                  );
                }
                return Promise.resolve(null);
              }),
            );
          }
          return Promise.all(
            entries.map((entry, idx): Promise<string | null> => {
              const matchedFile = files[idx];
              const isImage =
                !entry.isDirectory &&
                ((matchedFile && matchedFile.type.startsWith("image/")) ||
                  /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)$/i.test(entry.path));
              if (isImage && matchedFile) {
                return readImageChipHtml(matchedFile);
              }
              const mediaKind = !entry.isDirectory
                ? (classifyMediaKindFromPath(entry.path) ??
                  (matchedFile?.type.startsWith("video/")
                    ? "video"
                    : matchedFile?.type.startsWith("audio/")
                      ? "audio"
                      : null))
                : null;
              if (mediaKind) {
                const name =
                  entry.path.split(/[\\/]/).filter(Boolean).pop() || entry.path;
                if (matchedFile && matchedFile.size > MAX_INLINE_MEDIA_BYTES) {
                  if (mediaKind === "video") {
                    const localStreamUrl = pluginMediaUrl(entry.path);
                    const src = localStreamUrl ?? URL.createObjectURL(matchedFile);
                    return extractLargeVideoToChipsHtml(
                      src,
                      name,
                      !localStreamUrl,
                    );
                  }
                  setMediaError(t("chatInput.media.tooLarge"));
                  return Promise.resolve(null);
                }
                setMediaError(null);
                const mimeType =
                  (matchedFile?.type && matchedFile.type.trim()) ||
                  getMediaMimeTypeFromPath(entry.path) ||
                  undefined;
                return Promise.resolve(
                  createMediaChipHtml({
                    kind: mediaKind,
                    name,
                    source: entry.path,
                    ...(mimeType ? { mimeType } : {}),
                  }),
                );
              }
              const name =
                entry.path.split(/[\\/]/).filter(Boolean).pop() || entry.path;
              const tag: FileTag = {
                path: entry.path,
                name,
                isDirectory: entry.isDirectory,
              };
              return Promise.resolve(createChipHtml(tag));
            }),
          );
        })
        .then((parts) => {
          insertChipsAt(parts, anchor);
        })
        .catch(() => {
          // Ignore path resolution failures
        });
    },
    [extractLargeVideoToChipsHtml, captureAnchor, insertChipsAt, t],
  );

  const insertDroppedPlainText = useCallback(
    (text: string) => {
      if (textareaRef.current) {
        textareaRef.current.focus();
      }
      if (text.length > TEXT_SNIPPET_THRESHOLD) {
        const tag: TextSnippetTag = {
          content: text,
          summary: buildTextSnippetSummary(text),
          charCount: text.length,
        };
        insertHtmlAtSelection(createTextSnippetChipHtml(tag));
        syncContent();
        return;
      }
      document.execCommand("insertText", false, text);
      syncContent();
    },
    [syncContent, textareaRef],
  );

  const insertWebTag = useCallback(
    (tag: WebTag) => {
      if (textareaRef.current) {
        textareaRef.current.focus();
      }
      insertHtmlAtSelection(createWebTagChipHtml(tag));
      syncContent();
      if (!tag.instanceId) {
        return;
      }
      const requestId = nextSnapshotRequestId();
      pendingWebSnapshotRef.current.set(requestId, {
        url: tag.url,
        title: tag.title,
        instanceId: tag.instanceId,
      });
      window.setTimeout(() => {
        pendingWebSnapshotRef.current.delete(requestId);
      }, WEB_SNAPSHOT_TIMEOUT_MS);
      window.dispatchEvent(
        new CustomEvent<WebSnapshotRequest>(WEB_SNAPSHOT_REQUEST_EVENT, {
          detail: {
            requestId,
            instanceId: tag.instanceId,
            url: tag.url,
          },
        }),
      );
    },
    [syncContent, textareaRef],
  );

  const handleSelectFiles = useCallback(async () => {
    try {
      const selected = await window.snow.selectFiles(
        t("plusMenu.selectFilesTitle"),
      );
      if (!selected || selected.length === 0) {
        return;
      }
      const parts = selected.map((item) => {
        const path = item.path;
        const name = path.split(/[\\/]/).filter(Boolean).pop() || path;
        if (!item.isDirectory) {
          const mediaKind = classifyMediaKindFromPath(path);
          if (mediaKind) {
            const mimeType = getMediaMimeTypeFromPath(path) ?? undefined;
            return createMediaChipHtml({
              kind: mediaKind,
              name,
              source: path,
              ...(mimeType ? { mimeType } : {}),
            });
          }
        }
        return createChipHtml({ path, name, isDirectory: item.isDirectory });
      });
      setMediaError(null);
      if (textareaRef.current) {
        textareaRef.current.focus();
      }
      insertHtmlAtSelection(parts.join(" "));
      syncContent();
    } catch {
      // Dialog cancelled or failed
    }
  }, [syncContent, t, textareaRef]);

  const handleSelectFolders = useCallback(async () => {
    try {
      const selected = await window.snow.selectDirectories(
        t("plusMenu.selectFoldersTitle"),
      );
      if (!selected || selected.length === 0) {
        return;
      }
      const parts = selected.map((item) => {
        const path = item.path;
        const name = path.split(/[\\/]/).filter(Boolean).pop() || path;
        if (!item.isDirectory) {
          const mediaKind = classifyMediaKindFromPath(path);
          if (mediaKind) {
            const mimeType = getMediaMimeTypeFromPath(path) ?? undefined;
            return createMediaChipHtml({
              kind: mediaKind,
              name,
              source: path,
              ...(mimeType ? { mimeType } : {}),
            });
          }
        }
        return createChipHtml({ path, name, isDirectory: item.isDirectory });
      });
      setMediaError(null);
      if (textareaRef.current) {
        textareaRef.current.focus();
      }
      insertHtmlAtSelection(parts.join(" "));
      syncContent();
    } catch {
      // Dialog cancelled or failed
    }
  }, [syncContent, t, textareaRef]);

  const plusMenuSections = useMemo<PlusMenuSection[]>(
    () => [
      {
        id: "add",
        label: t("plusMenu.sectionAdd"),
        items: [
          {
            id: "files",
            label: t("plusMenu.files"),
            icon: FilePlus,
            onSelect: () => void handleSelectFiles(),
          },
          {
            id: "folders",
            label: t("plusMenu.folders"),
            icon: FolderPlus,
            onSelect: () => void handleSelectFolders(),
          },
        ],
      },
    ],
    [t, handleSelectFiles, handleSelectFolders],
  );

  const convertMediaToKeyframes = useCallback(async (): Promise<void> => {
    const el = textareaRef.current;
    if (!el || extractingVideoKeyframes) return;
    const videoChips = Array.from(
      el.querySelectorAll<HTMLElement>(
        '[data-media-tag="true"][data-media-kind="video"]',
      ),
    );
    if (videoChips.length === 0) return;

    setExtractingVideoKeyframes(true);
    setMediaError(null);
    setMediaNotice(
      t("chatInput.media.extractingKeyframes", {
        defaultValue: "Sampling timestamped keyframes for large video...",
      }),
    );
    let totalFrames = 0;
    try {
      for (const chip of videoChips) {
        const source = chip.getAttribute("data-media-source")?.trim() ?? "";
        const name = chip.getAttribute("data-media-name")?.trim() || "video.mp4";
        const playableSrc = source.startsWith("data:")
          ? source
          : (libraryMediaUrl(source) ?? pluginMediaUrl(source) ?? "");
        if (!playableSrc) continue;
        const result = await extractVideoKeyframes({
          src: playableSrc,
          fileName: name,
        });
        totalFrames += result.frames.length;
        const html = [
          escapeHtmlText(result.caption),
          ...result.frames.map((frame) =>
            createImageChipHtml({
              name: buildKeyframeImageName(name, frame.timestampLabel),
              dataUrl: frame.dataUrl,
            }),
          ),
        ].join(" ");
        const tpl = document.createElement("template");
        tpl.innerHTML = html;
        if (chip.isConnected) {
          chip.replaceWith(tpl.content);
        }
      }
      if (totalFrames > 0) {
        syncContent();
        setMediaNotice(
          t("chatInput.media.keyframesExtracted", {
            defaultValue:
              "Converted video into {{count}} timestamped keyframe(s).",
            values: { count: totalFrames },
          }),
        );
      } else {
        setMediaNotice(null);
        setMediaError(
          t("chatInput.media.keyframeFailed", {
            defaultValue: "Unable to sample keyframes from this video.",
          }),
        );
      }
    } catch {
      setMediaNotice(null);
      setMediaError(
        t("chatInput.media.keyframeFailed", {
          defaultValue: "Unable to sample keyframes from this video.",
        }),
      );
    } finally {
      setExtractingVideoKeyframes(false);
    }
  }, [extractingVideoKeyframes, syncContent, t, textareaRef]);

  return {
    syncContent,
    insertFileTag,
    insertFileTags,
    insertElementTag,
    insertImageFromFile,
    insertImageFiles,
    insertExternalFiles,
    insertDroppedPlainText,
    insertWebTag,
    handleSelectFiles,
    handleSelectFolders,
    plusMenuSections,
    mediaError,
    clearMediaError,
    mediaNotice,
    clearMediaNotice,
    extractingVideoKeyframes,
    convertMediaToKeyframes,
  };
};
