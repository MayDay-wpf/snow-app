import { getCodeLanguageFromPath as getLanguageFromFileName } from "../../utils/syntaxHighlight";
import { isImeComposing } from "../../../shared/imeKeyboard";
import {
  AlertCircle,
  CaseSensitive,
  ChevronDown,
  ChevronUp,
  Code2,
  Copy,
  CopySlash,
  Download,
  Eye,
  FileInput,
  FileText,
  Image as ImageIcon,
  Loader2,
  MessageSquare,
  MessageSquarePlus,
  Pencil,
  RefreshCw,
  Save,
  Search,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useKeyboardShortcutsSettings } from "../KeyboardShortcutsProvider";
import { keyToDisplay } from "../../utils/shortcutUtils";
import {
  openResolvedLocalEntry,
  openResolvedRemoteEntry,
} from "../../utils/fileLinkOpen";
import { useI18n } from "../../i18n";
import { MarkdownBlock } from "../mainContent/chatMessages/components/markdownRenderer";
import { ContextMenu, type ContextMenuItem } from "../common/ContextMenu";
import type {
  FileSelectionTag,
  FileTag,
} from "../mainContent/chatInput/fileTagUtils";
import { INSERT_FILE_TAGS_EVENT } from "../mainContent/chatInput/fileTagUtils";
import {
  computeFoldRegions,
  createLineIndex,
  type FoldRegion,
} from "./fileViewer/codeText";
import { CodeEditor, type CodeEditorHandle } from "./fileViewer/CodeEditor";
import { CodeViewer, type CodeViewerHandle } from "./fileViewer/CodeViewer";
import type {
  CodeReviewMark,
  CodeSearchMarks,
} from "./fileViewer/codeMirrorSupport";
import type { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { rightPanelEvents } from "./rightPanelEvents";
import {
  FileReviewPanel,
  FILE_REVIEW_HIGHLIGHT_COLOR_COUNT,
  type FileReviewHighlight,
} from "./FileReviewPanel";
import {
  captureFileTextRange,
  FILE_REVIEW_MAX_SELECTION_CHARS,
  type FileReviewDraftAnchor,
  type FileReviewLocation,
} from "./fileViewer/fileReviewAnchors";
import { FilePreviewView } from "./fileViewer/FilePreviewView";
import { formatSize } from "./fileViewer/formatSize";
import { OfficeEditorView } from "./fileViewer/OfficeEditorView";
import {
  isOfficeDocumentKind,
  type OfficeEditorHandle,
} from "./fileViewer/officeEditor";
import {
  PreviewUnavailable,
  type PreviewUnavailableInfo,
} from "./fileViewer/PreviewUnavailable";
import type { FileContentResult, FilePreviewResult } from "./types";

type FileViewerContentProps = {
  filePath: string;
  fileName: string;
  isSsh: boolean;
  sshSessionId?: string | null;
  sshWorkspaceRoot?: string;
  sshWorkspaceId?: string;
  focusLine?: number;
  /** 定位请求序号：同一行重复点击时 focusLine 不变，用它触发重新滚动。 */
  focusRequest?: number;
  onDirtyChange?: (dirty: boolean) => void;
  /** 在文件所在目录打开终端。 */
  onOpenTerminal?: (cwd: string) => void;
  /** 加载完成后自动进入编辑模式（供资源管理器双击快速编辑弹窗使用）。 */
  initialEditMode?: boolean;
  /**
   * 虚拟文件编辑模式：不读写磁盘文件，初始内容与保存均由宿主提供
   * （如用户脚本编辑器复用带行号/语法高亮的编辑体验）。
   */
  virtualSource?: {
    /** 初始内容。 */
    content: string;
    /** 初始即视为已修改（新建场景下允许直接保存）。 */
    initialDirty?: boolean;
    /** 保存回调，Promise resolve 即视为保存成功。 */
    onSave: (content: string) => Promise<void>;
  };
};

/** 文内搜索匹配数上限，避免超大文件单字符查询卡死。 */
const SEARCH_MATCH_LIMIT = 10000;
/** 视口内高亮矩形渲染上限，超出时只渲染搜索导航命中的矩形。 */
const SEARCH_MARK_RENDER_LIMIT = 2000;
/** 编辑模式下可作为初始查询的选区最大长度。 */
const SEARCH_SEED_MAX_LENGTH = 200;
/** 超过该行数视为超大文件：放弃缩进折叠（对齐 VS Code 大文件策略）。 */
const FOLD_MAX_LINES = 200000;
/** 超过该行数时把折叠计算延后到空闲时段，避免拖慢首屏。 */
const FOLD_IDLE_MIN_LINES = 20000;
/** 编辑器内容同步到 React 状态的防抖间隔（ms）。 */
const EDITOR_SYNC_DELAY = 200;
/** 审阅面板上下结构切换阈值：与 fileReview.css 的 @container 断点一致。 */
const REVIEW_STACK_BREAKPOINT = 520;
/** 上下结构下审阅面板高度下限与正文区保留下限（px）。 */
const REVIEW_PANEL_MIN_HEIGHT = 160;
const REVIEW_BODY_MIN_HEIGHT = 160;

type SearchMatch = {
  start: number;
  end: number;
  line: number;
  lineStart: number;
};

// Extracted documents and text that cannot round-trip to its original encoding
// are searchable/copyable previews, never editable source files.
const isReadOnlyPreview = (content: FileContentResult): boolean =>
  content.mimeType === "application/x-snow-document-text" ||
  content.mimeType === "application/x-snow-text-preview";

const isEditable = (content: FileContentResult): boolean =>
  !content.isBinary && !content.isImage && !isReadOnlyPreview(content);

/** Rust 预览结果转不可预览面板信息；不存在的文件不显示大小。 */
const toUnavailableInfo = (
  result: FilePreviewResult,
): PreviewUnavailableInfo => ({
  reason: result.reason || "read_failed",
  kind: result.kind,
  size: result.reason === "not_found" ? null : result.size,
  limit: result.limit,
  signature: result.signature,
  detail: result.detail,
});

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const serializeRemoteVersion = (
  version: FileContentResult["remoteVersion"] | undefined,
): string => JSON.stringify(version ?? { exists: false });

/** 解析 markdown 链接路径：支持 `path:line` 与 `path#Lline` 行号定位。 */
const parseHrefPathWithLine = (
  raw: string,
): { path: string; line?: number } => {
  // 冒号后必须为纯数字，避免误伤 Windows 盘符（C:\foo）。
  const hashMatch = raw.match(/^(.+?)#L(\d+)$/i);
  if (hashMatch) {
    return { path: hashMatch[1], line: parseInt(hashMatch[2], 10) };
  }
  const lineMatch = raw.match(/^(.+):(\d+)$/);
  if (lineMatch) {
    return { path: lineMatch[1], line: parseInt(lineMatch[2], 10) };
  }
  return { path: raw };
};

/**
 * 将 markdown 链接路径解析为可打开文件的绝对路径（基于当前文件所在目录）。
 * 支持 Windows 盘符 / POSIX 绝对路径 / SSH 路径 / 相对路径（含 ./ 与 ../）。
 */
const resolveHrefPath = (
  baseFilePath: string,
  raw: string,
): { path: string; line?: number } | null => {
  const { path: hrefPath, line } = parseHrefPathWithLine(raw);
  if (!hrefPath) {
    return null;
  }
  // 绝对路径（Windows 盘符 / POSIX / SSH 风格）直接使用。
  if (
    /^[a-zA-Z]:[\\/]/.test(hrefPath) ||
    hrefPath.startsWith("/") ||
    hrefPath.startsWith("\\")
  ) {
    return { path: hrefPath, line };
  }
  // 相对路径：基于当前文件所在目录解析（统一归一化分隔符处理 ./ 与 ../）。
  const sep = baseFilePath.includes("\\") ? "\\" : "/";
  const normSep = "/";
  const dir = baseFilePath.replace(/\\/g, normSep).replace(/[^/]+$/, "");
  const parts = `${dir}${hrefPath.replace(/\\/g, normSep)}`.split(normSep);
  const root = parts[0] === "" ? normSep : "";
  const stack: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  const joined = stack.join(normSep);
  const resolved = `${root}${joined}`;
  return {
    path: sep === "\\" ? resolved.replace(/\//g, "\\") : resolved,
    line,
  };
};

export function FileViewerContent({
  filePath,
  fileName,
  isSsh,
  sshSessionId,
  sshWorkspaceRoot,
  sshWorkspaceId,
  focusLine,
  focusRequest,
  onDirtyChange,
  onOpenTerminal,
  initialEditMode = false,
  virtualSource,
}: FileViewerContentProps): React.JSX.Element {
  const { t } = useI18n();
  const { registerScopedHandler } = useKeyboardShortcutsSettings();
  const [content, setContent] = useState<FileContentResult | null>(null);
  const [loading, setLoading] = useState(true);
  // 不可预览（文件缺失 / 超限 / 格式不符 / 读取失败）：显示本地化面板与可操作出口。
  const [unavailable, setUnavailable] = useState<PreviewUnavailableInfo | null>(
    null,
  );
  // 本地文件的结构化预览（表格 / SQLite）与 Office 文档编辑（xlsx / docx / pptx）。
  const [preview, setPreview] = useState<FilePreviewResult | null>(null);
  const previewRef = useRef<FilePreviewResult | null>(null);
  previewRef.current = preview;
  // 结构化预览与「抽取文本」视图切换；抽取文本复用 readFileContent 的文档文本，
  // 搜索、复制与审阅标注都在抽取文本上进行。
  const [previewMode, setPreviewMode] = useState<"preview" | "text">("preview");
  const previewModeRef = useRef(previewMode);
  previewModeRef.current = previewMode;
  // 当前请求的工作表 / 数据表（null = 第一个），外部修改重载时保持不变。
  const [previewSection, setPreviewSection] = useState<string | null>(null);
  const previewSectionRef = useRef(previewSection);
  previewSectionRef.current = previewSection;
  const [loadingSection, setLoadingSection] = useState<string | null>(null);
  // Office 编辑器打开失败（渲染层解析失败）。
  const [previewFailure, setPreviewFailure] =
    useState<PreviewUnavailableInfo | null>(null);
  // Office 文档编辑（xlsx / docx / pptx）：编辑器命令接口、编辑序号（判断保存期间
  // 是否又有新编辑）、磁盘内容摘要（识别自身保存触发的文件变更）、编辑器挂载代次
  // （打开新的磁盘内容时重新挂载）以及有未保存修改时等待用户确认的外部修改。
  const officeEditorRef = useRef<OfficeEditorHandle | null>(null);
  const officeChangeSeqRef = useRef(0);
  const officeDigestRef = useRef("");
  const officeSavingRef = useRef(false);
  const [officeEpoch, setOfficeEpoch] = useState(0);
  const [officePendingPreview, setOfficePendingPreview] =
    useState<FilePreviewResult | null>(null);
  const [textLoading, setTextLoading] = useState(false);
  const [textError, setTextError] = useState<string | null>(null);
  const [svgMode, setSvgMode] = useState<"image" | "code">("image");
  // Markdown 文件阅读模式：preview = 渲染预览（标题/列表/链接/代码块），
  // code = 源码视图（保留行号与文内搜索）。
  const [mdMode, setMdMode] = useState<"preview" | "code">("preview");
  const [copied, setCopied] = useState(false);
  // SSH 预览刷新（手动重新读取远端文件）进行中。
  const [refreshing, setRefreshing] = useState(false);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
  } | null>(null);

  const isMarkdown = /\.(md|markdown)$/i.test(fileName);

  // 带行号打开 Markdown 时切到源码视图：预览模式没有可定位的行。
  useEffect(() => {
    if (isMarkdown && focusLine != null && focusLine > 0) {
      setMdMode("code");
    }
  }, [isMarkdown, focusLine, focusRequest]);

  // markdown 预览的相对图片基准目录：只有本地文件能经 img-proxy 读盘
  // （SSH 远端与虚拟文件没有本地路径）。
  const markdownImageBaseDir = useMemo(() => {
    if (isSsh || virtualSource) return undefined;
    const index = Math.max(
      filePath.lastIndexOf("/"),
      filePath.lastIndexOf("\\"),
    );
    return index > 0 ? filePath.slice(0, index) : undefined;
  }, [filePath, isSsh, virtualSource]);

  /** 获取当前选中的文本（编辑/代码视图读编辑器选区，否则读浏览器选区）。 */
  const getSelectedText = (): string => {
    const fromEditor = editMode
      ? editorRef.current?.getSelectedText()
      : viewerRef.current?.getSelectedText();
    return fromEditor ?? window.getSelection()?.toString() ?? "";
  };

  // Edit mode state
  const [editMode, setEditMode] = useState(false);
  // 仅显式进入编辑（快捷编辑弹窗 / 点击编辑按钮）时自动聚焦，打开文件不抢输入焦点。
  const [editAutoFocus, setEditAutoFocus] = useState(initialEditMode);
  const [editedContent, setEditedContent] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState(false);
  const [saveGuarantee, setSaveGuarantee] = useState<
    "strong_atomic" | "atomic_best_effort" | "compatibility" | null
  >(null);
  const [draftStatus, setDraftStatus] = useState<"pending" | "conflict" | null>(
    null,
  );
  // 磁盘内容被外部修改、但编辑器有未保存修改时的待应用内容（提示用户重载）。
  const [externalChange, setExternalChange] =
    useState<FileContentResult | null>(null);

  const originalContentRef = useRef("");
  // 供文件变更订阅（长生命周期）读取最新状态，避免状态变化时反复重订阅。
  const contentRef = useRef<FileContentResult | null>(null);
  contentRef.current = content;
  const editModeRef = useRef(false);
  editModeRef.current = editMode;
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const editedContentRef = useRef("");
  editedContentRef.current = editedContent;
  // 编辑器命令接口与最新文档状态（逐键只更新引用，不序列化全文）。
  const editorRef = useRef<CodeEditorHandle | null>(null);
  // 行号跳转（当前值）：带行号打开时保持阅读视图，不自动进编辑模式。
  const focusLineRef = useRef(focusLine);
  focusLineRef.current = focusLine;
  const editorStateRef = useRef<EditorState | null>(null);
  const editorSyncTimerRef = useRef<number | null>(null);
  const onDirtyChangeRef = useRef(onDirtyChange);
  // 虚拟文件源保存在 ref 中：宿主每次渲染传入的对象引用都会变化，
  // 但加载/保存只应在挂载与用户操作时读取，避免触发重复加载。
  const virtualSourceRef = useRef(virtualSource);
  virtualSourceRef.current = virtualSource;
  const draftSnapshotRef = useRef<{
    profileId: string;
    workspaceId: string;
    remotePath: string;
    baseVersionJson: string;
    content: string;
    dirty: boolean;
    status: "pending" | "conflict";
  } | null>(null);
  const sawSshDisconnectRef = useRef(false);

  const canPersistRemoteDraft =
    isSsh &&
    typeof sshSessionId === "string" &&
    sshSessionId.startsWith("ssh-profile:") &&
    Boolean(sshWorkspaceId);

  // 只读代码视图（查看模式）的命令式接口。
  const viewerRef = useRef<CodeViewerHandle | null>(null);
  const zoomPercent = useRef(100);
  const bindViewerZoom = useCallback((body: HTMLDivElement | null) => {
    if (!body) return;
    const applyZoom = () => {
      body.style.setProperty(
        "--file-viewer-zoom",
        String(zoomPercent.current / 100),
      );
      // 字号改变后重新测量行高，避免选区错位。
      const editor = body.querySelector<HTMLElement>(
        ".file-viewer-cm .cm-editor",
      );
      if (editor) EditorView.findFromDOM(editor)?.requestMeasure();
    };
    applyZoom();
    const onWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey) || !event.deltaY) return;
      event.preventDefault();
      event.stopPropagation();
      const unit =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? 16
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? 100
            : 1;
      const next = Math.max(
        50,
        Math.min(300, zoomPercent.current - (event.deltaY * unit) / 10),
      );
      if (next === zoomPercent.current) return;
      zoomPercent.current = next;
      applyZoom();
    };
    body.addEventListener("wheel", onWheel, { capture: true, passive: false });
    return () => body.removeEventListener("wheel", onWheel, true);
  }, []);

  // ===== 文内搜索（Ctrl/Cmd+F）相关 =====
  // 文件区持有焦点时 openSearch 快捷键被接管为文内搜索（scoped 拦截），
  // 失焦后自动回落到全局聚合搜索。RightPanel 为 keep-alive 多实例共存，
  // 只有持有焦点的实例会拦截。
  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  // 锚点：打开搜索时记录光标位置，首个命中落在锚点附近；null 表示未设置。
  const searchAnchorRef = useRef<number | null>(null);
  // 导航时钟：仅显式导航（打开/上一个/下一个）时才在编辑模式重设选区，
  // 避免用户输入时不断覆盖其光标。
  const searchNavTickRef = useRef(0);
  const lastHandledNavTickRef = useRef(0);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [searchIndex, setSearchIndex] = useState(0);

  useEffect(() => {
    onDirtyChangeRef.current = onDirtyChange;
  }, [onDirtyChange]);

  useEffect(() => {
    onDirtyChangeRef.current?.(dirty);
  }, [dirty]);

  const loadFile = useCallback(async () => {
    const jumpToLine = focusLineRef.current;
    setLoading(true);
    setUnavailable(null);
    setPreview(null);
    setPreviewMode("preview");
    setPreviewSection(null);
    setPreviewFailure(null);
    setOfficePendingPreview(null);
    setTextError(null);
    setEditMode(false);
    setDirty(false);
    setSaveError(null);
    setSavedAt(false);
    setSaveGuarantee(null);
    setDraftStatus(null);
    setEditedContent("");
    editorStateRef.current = null;
    // 带行号跳转的 Markdown 直接进源码视图，预览模式没有可定位的行。
    setMdMode(jumpToLine != null && isMarkdown ? "code" : "preview");
    setExternalChange(null);
    try {
      let result: FileContentResult;
      const virtual = virtualSourceRef.current;
      if (virtual) {
        result = {
          content: virtual.content,
          isBinary: false,
          isImage: false,
          isSvg: false,
          mimeType: "text/plain",
          encoding: "utf-8",
          size: new Blob([virtual.content]).size,
        };
      } else if (isSsh && sshSessionId) {
        result = await window.snow.sshReadFile(sshSessionId, filePath);
      } else {
        // 本地文件先由 Rust 判定：结构化预览 / 不可预览原因 / 继续按文本读取。
        const previewResult = await window.snow.readFilePreview(filePath);
        if (previewResult.status !== "passthrough") {
          setContent(null);
          originalContentRef.current = "";
          if (previewResult.status === "ready") {
            officeDigestRef.current = previewResult.digest;
            setPreview(previewResult);
          } else {
            setUnavailable(toUnavailableInfo(previewResult));
          }
          return;
        }
        result = await window.snow.readFileContent(filePath);
      }
      setContent(result);
      originalContentRef.current = result.content;
      // 代码类文件默认直接进入编辑模式；Markdown 与 SVG 仍以阅读视图优先。
      const editable = isEditable(result);
      if (
        editable &&
        (initialEditMode ||
          (jumpToLine == null && !isMarkdown && !result.isSvg))
      ) {
        setEditMode(true);
        setEditedContent(result.content);
        setEditAutoFocus(initialEditMode);
        setDirty(Boolean(virtual?.initialDirty));
        setSaveError(null);
        setSavedAt(false);
        setSaveGuarantee(null);
        if (isMarkdown) {
          setMdMode("code");
        }
      }
      if (canPersistRemoteDraft && sshSessionId && sshWorkspaceId) {
        try {
          const drafts = await window.snow.sshListRemoteDrafts(
            sshWorkspaceId,
            sshSessionId,
          );
          const draft = drafts.find((item) => item.remotePath === filePath);
          if (draft) {
            const isCurrentBaseVersion =
              draft.baseVersionJson ===
              serializeRemoteVersion(result.remoteVersion);
            setEditMode(true);
            setEditedContent(draft.content);
            // 编辑器可能已按原文挂载（快速编辑），需同步替换为草稿。
            editorRef.current?.setText(draft.content);
            setDirty(draft.content !== result.content);
            setDraftStatus(isCurrentBaseVersion ? draft.status : "conflict");
            if (!isCurrentBaseVersion) {
              setSaveError(
                t("rightPanel.fileViewerSaveConflict", {
                  defaultValue:
                    "The remote file changed. Reload it before saving your changes.",
                }),
              );
              void window.snow.sshUpsertRemoteDraft({
                ...draft,
                status: "conflict",
              });
            }
          }
        } catch {
          // A draft lookup must not make a readable remote file unavailable.
        }
      }
    } catch (err) {
      setContent(null);
      setUnavailable({
        reason: "read_failed",
        kind: "",
        size: null,
        detail: errorMessage(err),
      });
    } finally {
      setLoading(false);
    }
  }, [
    canPersistRemoteDraft,
    filePath,
    initialEditMode,
    isSsh,
    sshSessionId,
    sshWorkspaceId,
    t,
  ]);

  useEffect(() => {
    void loadFile();
  }, [loadFile]);

  // 结构化预览布局：预览模式，或切到抽取文本但文本尚未就绪（加载中 / 失败）。
  const showPreviewLayout =
    preview != null && (previewMode === "preview" || content == null);

  const showCodeView =
    content != null &&
    !showPreviewLayout &&
    !content.isBinary &&
    !content.isImage &&
    !editMode &&
    !(isMarkdown && mdMode === "preview") &&
    !(content.isSvg && svgMode === "image");

  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewSelection, setReviewSelection] =
    useState<FileReviewDraftAnchor | null>(null);
  const [reviewCandidate, setReviewCandidate] =
    useState<FileReviewDraftAnchor | null>(null);
  // 右键那一刻的选区锚点（不限长度）：供「添加到会话」整段带走选中原文。
  const [selectionAnchor, setSelectionAnchor] =
    useState<FileReviewDraftAnchor | null>(null);
  const [reviewHighlights, setReviewHighlights] = useState<
    Record<string, FileReviewHighlight>
  >({});
  const [reviewScroll, setReviewScroll] = useState<{
    location: FileReviewLocation;
    seq: number;
  } | null>(null);
  // 左右模式的审阅面板宽度（px，拖拽分隔条实时更新；null 表示用样式默认值）。
  const [reviewPanelWidth, setReviewPanelWidth] = useState<number | null>(null);
  // 上下模式的审阅面板高度（px，同上；null 表示用样式默认值 42%）。
  const [reviewPanelHeight, setReviewPanelHeight] = useState<number | null>(
    null,
  );
  const [reviewStacked, setReviewStacked] = useState(false);
  const [reviewResizing, setReviewResizing] = useState(false);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const reviewSourceKey = virtualSource
    ? ""
    : isSsh
      ? sshWorkspaceId
        ? `ssh:${sshWorkspaceId}`
        : ""
      : "local";
  const canReview = Boolean(
    reviewSourceKey && content && !content.isBinary && !content.isImage,
  );
  const reviewRepresentation =
    content?.mimeType === "application/x-snow-document-text"
      ? ("extracted-text" as const)
      : ("source" as const);

  useEffect(() => {
    setReviewOpen(false);
    setReviewSelection(null);
    setReviewCandidate(null);
    setSelectionAnchor(null);
    setReviewHighlights({});
    setReviewScroll(null);
  }, [filePath, reviewSourceKey]);
  useEffect(() => {
    setReviewSelection(null);
    setReviewCandidate(null);
    setSelectionAnchor(null);
    setReviewHighlights({});
    setReviewScroll(null);
  }, [content?.content, editMode]);

  // 文本行模型：一次扫描得到行边界，行号、折叠、虚拟窗口与搜索定位共用。
  // 编辑模式由 CodeMirror 自行维护文档。
  const lineIndex = useMemo(
    () => (content && showCodeView ? createLineIndex(content.content) : null),
    [content, showCodeView],
  );
  const reviewIndex = useMemo(
    () =>
      reviewOpen && canReview && content
        ? (lineIndex ?? createLineIndex(content.content))
        : null,
    [reviewOpen, canReview, content, lineIndex],
  );
  const captureSelection = (maxChars: number): FileReviewDraftAnchor | null => {
    const viewer = viewerRef.current;
    if (!canReview || !showCodeView || !viewer || !lineIndex) return null;
    const { from, to } = viewer.getSelection();
    return captureFileTextRange(
      lineIndex,
      from,
      to,
      reviewRepresentation,
      maxChars,
    );
  };
  const captureReview = (): FileReviewDraftAnchor | null =>
    captureSelection(FILE_REVIEW_MAX_SELECTION_CHARS);
  const captureSessionSelection = (): FileReviewDraftAnchor | null =>
    captureSelection(Number.POSITIVE_INFINITY);
  const addReview = (anchor: FileReviewDraftAnchor | null): void => {
    if (!anchor) return;
    setReviewSelection(anchor);
    setReviewOpen(true);
    setContextMenu(null);
  };
  // 右键菜单「添加到会话」：选区连同文件路径与行号编码为一个 file-selection chip
  // （只给行号时 AI 需自行读取整行，与用户实际选中的词不对应）；无选区时退回文件 chip。
  const addFileToSession = (): void => {
    setContextMenu(null);
    if (virtualSource) return;
    const anchor = selectionAnchor;
    const tags: (FileTag | FileSelectionTag)[] = anchor
      ? [
          {
            path: filePath,
            name: fileName,
            startLine: anchor.startLine,
            endLine: anchor.endLine,
            content: anchor.quote,
            representation: anchor.representation,
          },
        ]
      : [{ path: filePath, name: fileName, isDirectory: false }];
    window.dispatchEvent(
      new CustomEvent<(FileTag | FileSelectionTag)[]>(INSERT_FILE_TAGS_EVENT, {
        detail: tags,
      }),
    );
  };
  const toggleReviewHighlight = (
    id: string,
    location: FileReviewLocation,
  ): void => {
    if (reviewHighlights[id]) {
      setReviewHighlights((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      return;
    }
    setReviewHighlights((prev) => {
      const used = new Set(Object.values(prev).map((item) => item.colorIndex));
      let colorIndex = 0;
      while (
        colorIndex < FILE_REVIEW_HIGHLIGHT_COLOR_COUNT &&
        used.has(colorIndex)
      ) {
        colorIndex += 1;
      }
      if (colorIndex >= FILE_REVIEW_HIGHLIGHT_COLOR_COUNT) {
        colorIndex =
          Object.keys(prev).length % FILE_REVIEW_HIGHLIGHT_COLOR_COUNT;
      }
      return { ...prev, [id]: { location, colorIndex } };
    });
    setReviewScroll((prev) => ({ location, seq: (prev?.seq ?? 0) + 1 }));
  };

  // 组件宽度决定审阅面板是左右还是上下结构（与 fileReview.css 断点一致），
  // 拖拽方向随之切换：窄宽度下改为调整面板高度。
  // 依赖 loading/unavailable/showPreviewLayout：首屏走 loading、不可预览或结构化
  // 预览分支时根节点尚未挂载（rootRef 为空），此时建立 observer 会静默失败，
  // 导致上下结构下拖拽方向判错。
  useEffect(() => {
    if (loading || unavailable || showPreviewLayout) return;
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    const apply = (width: number): void => {
      setReviewStacked(width > 0 && width <= REVIEW_STACK_BREAKPOINT);
    };
    apply(root.clientWidth);
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      apply(entry.contentBoxSize?.[0]?.inlineSize ?? entry.contentRect.width);
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [loading, unavailable, showPreviewLayout]);

  /**
   * 拖拽左右模式的分隔条调整审阅面板宽度：宽度取「工作区右缘 - 指针」，
   * 下限保留正文可用宽度（左侧至少 240px）。
   */
  const handleReviewResizeStart = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const workspace = workspaceRef.current;
      if (!workspace || event.button !== 0) return;
      event.preventDefault();
      const rect = workspace.getBoundingClientRect();
      const minWidth = 220;
      const maxWidth = Math.max(minWidth, rect.width - 240);
      setReviewResizing(true);
      const handleMove = (moveEvent: PointerEvent): void => {
        const next = Math.min(
          maxWidth,
          Math.max(minWidth, rect.right - moveEvent.clientX),
        );
        setReviewPanelWidth(Math.round(next));
      };
      const handleEnd = (): void => {
        window.removeEventListener("pointermove", handleMove);
        window.removeEventListener("pointerup", handleEnd);
        setReviewResizing(false);
      };
      window.addEventListener("pointermove", handleMove);
      window.addEventListener("pointerup", handleEnd);
    },
    [],
  );

  /** 上下模式的分隔条：高度取「工作区下缘 - 指针」，上下各保留下限高度。 */
  const handleReviewResizeStartY = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const workspace = workspaceRef.current;
      if (!workspace || event.button !== 0) return;
      event.preventDefault();
      const rect = workspace.getBoundingClientRect();
      const maxHeight = Math.max(
        REVIEW_PANEL_MIN_HEIGHT,
        rect.height - REVIEW_BODY_MIN_HEIGHT,
      );
      setReviewResizing(true);
      const handleMove = (moveEvent: PointerEvent): void => {
        const next = Math.min(
          maxHeight,
          Math.max(REVIEW_PANEL_MIN_HEIGHT, rect.bottom - moveEvent.clientY),
        );
        setReviewPanelHeight(Math.round(next));
      };
      const handleEnd = (): void => {
        window.removeEventListener("pointermove", handleMove);
        window.removeEventListener("pointerup", handleEnd);
        setReviewResizing(false);
      };
      window.addEventListener("pointermove", handleMove);
      window.addEventListener("pointerup", handleEnd);
    },
    [],
  );

  // ===== 代码折叠（缩进折叠） =====
  // 折叠区域按缩进计算；收起时区域内的行不再渲染（虚拟窗口直接跳过），
  // 行号槽与代码列共用同一可视窗口与行高，因此两侧天然对齐。
  const [foldRegions, setFoldRegions] = useState<FoldRegion[]>([]);

  useEffect(() => {
    if (!lineIndex || !showCodeView || lineIndex.total > FOLD_MAX_LINES) {
      setFoldRegions([]);
      return;
    }
    const apply = (): void => {
      setFoldRegions(computeFoldRegions(lineIndex));
    };
    if (lineIndex.total < FOLD_IDLE_MIN_LINES) {
      apply();
      return;
    }
    if (typeof window.requestIdleCallback !== "function") {
      apply();
      return;
    }
    let cancelled = false;
    const handle = window.requestIdleCallback(
      () => {
        if (!cancelled) apply();
      },
      { timeout: 800 },
    );
    return () => {
      cancelled = true;
      window.cancelIdleCallback(handle);
    };
  }, [lineIndex, showCodeView]);

  // 审阅定位：直接滚动到目标行（编辑器会先展开所在折叠区域）。
  useEffect(() => {
    if (!reviewScroll || !showCodeView || editMode) return;
    viewerRef.current?.scrollToLine(reviewScroll.location.startLine);
  }, [editMode, reviewScroll, showCodeView]);

  const handleCopy = useCallback(() => {
    if (!content) return;
    navigator.clipboard.writeText(content.content).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    });
  }, [content]);

  /** 下载远端文件到本地：主进程弹出原生保存对话框并创建下载任务。 */
  const handleDownloadRemote = useCallback(() => {
    if (!isSsh || !sshWorkspaceId) return;
    // 用户取消保存或下载失败都不打断阅读器，静默忽略；也不触发草稿保存。
    void window.snow
      .sshTransferDownload({
        workspaceId: sshWorkspaceId,
        remotePaths: [filePath],
      })
      .catch(() => {});
  }, [filePath, isSsh, sshWorkspaceId]);

  /**
   * 应用外部修改：原地替换内容，不重建滚动容器，滚动位置与折叠状态保留。
   * 编辑模式下同步替换编辑器文档（不进撤销栈）。
   */
  const applyExternalContent = useCallback((next: FileContentResult) => {
    setContent(next);
    originalContentRef.current = next.content;
    setExternalChange(null);
    if (editModeRef.current) {
      editorRef.current?.setText(next.content);
      setEditedContent(next.content);
      setDirty(false);
      setSaveError(null);
      setSavedAt(false);
      setSaveGuarantee(null);
      setDraftStatus(null);
    }
  }, []);

  /** 切换工作表 / 数据表：Rust 按需读取该分区，列表与结构随结果一并刷新。 */
  const handleSelectSection = useCallback(
    (name: string): void => {
      setLoadingSection(name);
      void window.snow
        .readFilePreview(filePath, name)
        .then((next) => {
          if (next.status === "ready") {
            setPreview(next);
            setPreviewSection(name);
          } else {
            setPreview(null);
            setUnavailable(toUnavailableInfo(next));
          }
        })
        .catch((err: unknown) => {
          setPreview(null);
          setUnavailable({
            reason: "read_failed",
            kind: "",
            size: null,
            detail: errorMessage(err),
          });
        })
        .finally(() => setLoadingSection(null));
    },
    [filePath],
  );

  /** Office 编辑器打开失败：保留头部（可切到抽取文本），正文显示不可预览面板。 */
  const handlePreviewFailure = useCallback(
    (info: Omit<PreviewUnavailableInfo, "size">): void => {
      setPreviewFailure({ ...info, size: previewRef.current?.size ?? null });
    },
    [],
  );

  /** 已提交的 Office 编辑：编辑序号递增并标记未保存。 */
  const handleOfficeChange = useCallback((): void => {
    officeChangeSeqRef.current += 1;
    if (!dirtyRef.current) {
      dirtyRef.current = true;
      setDirty(true);
    }
    setSavedAt(false);
  }, []);

  /** 打开失败转不可预览面板；编辑过程中的错误显示在保存错误条，不打断编辑。 */
  const handleOfficeError = useCallback(
    (error: Error, fatal: boolean): void => {
      if (fatal) {
        handlePreviewFailure({
          reason: "parse_failed",
          kind: previewRef.current?.kind ?? "",
          detail: error.message,
        });
        return;
      }
      setSaveError(error.message);
    },
    [handlePreviewFailure],
  );

  /** 应用磁盘上的新内容：重新挂载编辑器，作废已缓存的抽取文本。 */
  const applyOfficePreview = useCallback((next: FilePreviewResult): void => {
    officeDigestRef.current = next.digest;
    setOfficeEpoch((epoch) => epoch + 1);
    setPreview(next);
    setPreviewFailure(null);
    setOfficePendingPreview(null);
    contentRef.current = null;
    setContent(null);
    dirtyRef.current = false;
    setDirty(false);
    setSaveError(null);
    setSavedAt(false);
  }, []);

  /**
   * 保存 Office 文档：编辑器序列化后由 Rust 原子写回。序列化完成后记下编辑序号，
   * 写盘期间若又有新编辑则保持未保存状态。
   */
  const handleOfficeSave = useCallback(async (): Promise<void> => {
    const editor = officeEditorRef.current;
    if (!editor || officeSavingRef.current) return;
    officeSavingRef.current = true;
    setSaving(true);
    setSaveError(null);
    setSavedAt(false);
    try {
      const bytes = await editor.save();
      const savedSeq = officeChangeSeqRef.current;
      const digest = await window.snow.writeOfficeDocument(filePath, bytes);
      officeDigestRef.current = digest;
      // 编辑器只在挂载时读取字节：更新预览只为切换视图后重新挂载时打开最新内容。
      setPreview((prev) =>
        prev ? { ...prev, data: bytes, size: bytes.byteLength, digest } : prev,
      );
      setOfficePendingPreview(null);
      setContent(null);
      const stillDirty = officeChangeSeqRef.current !== savedSeq;
      dirtyRef.current = stillDirty;
      setDirty(stillDirty);
      if (!stillDirty) {
        setSavedAt(true);
        window.setTimeout(() => setSavedAt(false), 2000);
      }
    } catch (err) {
      setSaveError(
        errorMessage(err) ||
          t("rightPanel.fileViewerSaveError", {
            defaultValue: "Failed to save file",
          }),
      );
    } finally {
      officeSavingRef.current = false;
      setSaving(false);
    }
  }, [filePath, t]);

  /** 编辑器内的保存入口（工具栏 / Ctrl/Cmd+S）：无修改时不写盘。 */
  const handleOfficeSaveRequest = useCallback((): void => {
    if (dirtyRef.current) {
      void handleOfficeSave();
    }
  }, [handleOfficeSave]);

  /** 切到抽取文本：首次切换时读取文档文本，之后复用缓存。 */
  const handleShowExtractedText = useCallback((): void => {
    const current = previewRef.current;
    if (current && isOfficeDocumentKind(current.kind) && dirtyRef.current) {
      // 抽取文本读取磁盘内容，切换会卸载编辑器并丢弃未保存的修改。
      if (!window.confirm(t("rightPanel.officeDiscardConfirm"))) {
        return;
      }
      if (officePendingPreview) {
        applyOfficePreview(officePendingPreview);
      } else {
        dirtyRef.current = false;
        setDirty(false);
        setSaveError(null);
      }
    }
    setSearchOpen(false);
    setPreviewMode("text");
    if (contentRef.current) return;
    setTextLoading(true);
    setTextError(null);
    void window.snow
      .readFileContent(filePath)
      .then((result) => {
        setContent(result);
        originalContentRef.current = result.content;
      })
      .catch((err: unknown) => setTextError(errorMessage(err)))
      .finally(() => setTextLoading(false));
  }, [applyOfficePreview, filePath, officePendingPreview, t]);

  const handleShowStructuredPreview = useCallback((): void => {
    setSearchOpen(false);
    setPreviewMode("preview");
  }, []);

  /**
   * SSH 手动刷新：重新读取远端文件并原地应用（仅预览模式使用）。
   * 内容未变则无操作；会话断开或文件暂不可读时保留当前内容，可稍后重试。
   */
  const handleRefreshRemote = useCallback(async (): Promise<void> => {
    if (!isSsh || !sshSessionId || refreshing) {
      return;
    }
    setRefreshing(true);
    try {
      const next = await window.snow.sshReadFile(sshSessionId, filePath);
      const current = contentRef.current;
      if (!current) {
        return;
      }
      if (next.content === current.content) {
        // 内容未变：仍同步远端版本（mtime 可能已变化），
        // 避免之后保存时因版本过期误报冲突。
        if (
          serializeRemoteVersion(next.remoteVersion) !==
          serializeRemoteVersion(current.remoteVersion)
        ) {
          setContent(next);
        }
        return;
      }
      if (editModeRef.current && dirtyRef.current) {
        // 有未保存修改时不覆盖，交由用户选择是否重载（防御性分支）。
        setExternalChange(next);
        return;
      }
      applyExternalContent(next);
    } catch {
      // 会话断开或远端文件暂不可读：保留当前内容，可稍后重试。
    } finally {
      setRefreshing(false);
    }
  }, [applyExternalContent, filePath, isSsh, refreshing, sshSessionId]);

  const handleEnterEditMode = useCallback(() => {
    if (!content || !isEditable(content)) return;
    // 编辑基于源码：markdown 预览模式下自动切回源码视图。
    if (isMarkdown) {
      setMdMode("code");
    }
    setEditMode(true);
    setEditedContent(content.content);
    setEditAutoFocus(true);
    setDirty(false);
    setSaveError(null);
    setSavedAt(false);
    setSaveGuarantee(null);
  }, [content, isMarkdown]);

  const handleExitEditMode = useCallback(() => {
    if (dirty) {
      const confirmed = window.confirm(
        t("rightPanel.fileViewerDiscardConfirm", {
          defaultValue:
            "You have unsaved changes. Discard them and leave edit mode?",
        }),
      );
      if (!confirmed) {
        return;
      }
    }
    if (canPersistRemoteDraft && sshSessionId && sshWorkspaceId) {
      void window.snow
        .sshDeleteRemoteDraft(sshSessionId, sshWorkspaceId, filePath)
        .catch(() => {
          // Keep an undeleted draft recoverable if SQLite is unavailable.
        });
    }
    if (draftSnapshotRef.current) {
      draftSnapshotRef.current.dirty = false;
    }
    // 本地修改已放弃：若磁盘上有等待中的外部修改，直接应用。
    if (externalChange) {
      applyExternalContent(externalChange);
    }
    setEditMode(false);
    setDirty(false);
    setSaveError(null);
    setSavedAt(false);
    setEditedContent("");
    editorStateRef.current = null;
  }, [
    applyExternalContent,
    canPersistRemoteDraft,
    dirty,
    externalChange,
    filePath,
    sshSessionId,
    sshWorkspaceId,
    t,
  ]);

  const handleValueChange = useCallback((next: string) => {
    setEditedContent(next);
    const isDirty = next !== originalContentRef.current;
    setDirty(isDirty);
    if (!isDirty) {
      setSaveError(null);
      setSavedAt(false);
      setDraftStatus(null);
    } else {
      setDraftStatus("pending");
    }
  }, []);

  /** 编辑器最新全文（编辑模式下读编辑器文档，否则读状态）。 */
  const getEditorText = useCallback((): string => {
    const latest = editModeRef.current ? editorStateRef.current : null;
    return latest ? latest.sliceDoc() : editedContentRef.current;
  }, []);

  // 编辑器每次变更只记最新文档并标脏（O(1)），全文序列化与状态同步延后防抖执行，
  // 避免大文件逐键触发整页重渲染。
  const handleEditorChange = useCallback(
    (state: EditorState, userEdit: boolean) => {
      editorStateRef.current = state;
      if (!userEdit) return;
      if (!dirtyRef.current) {
        dirtyRef.current = true;
        setDirty(true);
        setDraftStatus("pending");
      }
      if (editorSyncTimerRef.current != null) {
        window.clearTimeout(editorSyncTimerRef.current);
      }
      editorSyncTimerRef.current = window.setTimeout(() => {
        editorSyncTimerRef.current = null;
        const latest = editorStateRef.current;
        if (latest && editModeRef.current) {
          handleValueChange(latest.sliceDoc());
        }
      }, EDITOR_SYNC_DELAY);
    },
    [handleValueChange],
  );

  useEffect(
    () => () => {
      if (editorSyncTimerRef.current != null) {
        window.clearTimeout(editorSyncTimerRef.current);
      }
    },
    [],
  );

  const persistRemoteDraft = useCallback(
    async (status: "pending" | "conflict"): Promise<void> => {
      if (!canPersistRemoteDraft || !sshSessionId || !sshWorkspaceId) {
        return;
      }
      await window.snow.sshUpsertRemoteDraft({
        profileId: sshSessionId,
        workspaceId: sshWorkspaceId,
        remotePath: filePath,
        baseVersionJson: serializeRemoteVersion(content?.remoteVersion),
        content: getEditorText(),
        status,
      });
      if (draftSnapshotRef.current) {
        draftSnapshotRef.current.status = status;
      }
      setDraftStatus(status);
    },
    [
      canPersistRemoteDraft,
      content?.remoteVersion,
      editedContent,
      filePath,
      getEditorText,
      sshSessionId,
      sshWorkspaceId,
    ],
  );

  useEffect(() => {
    if (!dirty || !canPersistRemoteDraft) {
      return;
    }
    const timer = window.setTimeout(() => {
      void persistRemoteDraft("pending").catch(() => {
        // The editor remains dirty; the final unmount flush retries this write.
      });
    }, 750);
    return () => window.clearTimeout(timer);
  }, [canPersistRemoteDraft, dirty, persistRemoteDraft]);

  useEffect(() => {
    draftSnapshotRef.current =
      canPersistRemoteDraft && sshSessionId && sshWorkspaceId
        ? {
            profileId: sshSessionId,
            workspaceId: sshWorkspaceId,
            remotePath: filePath,
            baseVersionJson: serializeRemoteVersion(content?.remoteVersion),
            content: editedContent,
            dirty,
            status: draftStatus ?? "pending",
          }
        : null;
  }, [
    canPersistRemoteDraft,
    content?.remoteVersion,
    draftStatus,
    dirty,
    editedContent,
    filePath,
    sshSessionId,
    sshWorkspaceId,
  ]);

  useEffect(() => {
    return () => {
      const draft = draftSnapshotRef.current;
      if (!draft?.dirty) {
        return;
      }
      const latest = editorStateRef.current;
      void window.snow.sshUpsertRemoteDraft({
        ...draft,
        content: latest ? latest.sliceDoc() : draft.content,
        status: draft.status,
      });
    };
  }, []);

  const handleSave = useCallback(async () => {
    if (!dirty || saving || !content || !isEditable(content)) return;
    setSaving(true);
    setSaveError(null);
    setSavedAt(false);
    setSaveGuarantee(null);
    // 以编辑器最新文档为准（React 状态是防抖同步的）。
    const text = getEditorText();
    try {
      let remoteSave:
        | {
            guarantee: "strong_atomic" | "atomic_best_effort" | "compatibility";
            version: NonNullable<FileContentResult["remoteVersion"]>;
          }
        | undefined;
      const virtual = virtualSourceRef.current;
      if (virtual) {
        await virtual.onSave(text);
      } else if (isSsh) {
        if (!sshSessionId || !sshWorkspaceId || !content?.remoteVersion) {
          throw new Error(
            "Remote file save is missing its verified workspace or version",
          );
        }
        remoteSave = await window.snow.sshWriteFile(
          sshSessionId,
          filePath,
          text,
          {
            workspaceId: sshWorkspaceId,
            expectedVersion: content.remoteVersion,
          },
        );
      } else {
        await window.snow.writeFileContent(filePath, text);
      }
      originalContentRef.current = text;
      if (draftSnapshotRef.current) {
        draftSnapshotRef.current.dirty = false;
      }
      setExternalChange(null);
      setEditedContent(text);
      setDirty(false);
      setSavedAt(true);
      setSaveGuarantee(remoteSave?.guarantee ?? null);
      window.setTimeout(() => setSavedAt(false), 2000);
      if (content) {
        setContent({
          ...content,
          content: text,
          size: new Blob([text]).size,
          remoteVersion: remoteSave?.version ?? content.remoteVersion,
        });
      }
      if (canPersistRemoteDraft && sshSessionId && sshWorkspaceId) {
        try {
          await window.snow.sshDeleteRemoteDraft(
            sshSessionId,
            sshWorkspaceId,
            filePath,
          );
        } catch {
          // The remote write is already durable. A stale local draft is
          // recoverable and must not turn that successful save into an error.
        }
        setDraftStatus(null);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      setSaveError(
        /\[SSH_FILE_CONFLICT\]/.test(message)
          ? t("rightPanel.fileViewerSaveConflict", {
              defaultValue:
                "The remote file changed. Reload it before saving your changes.",
            })
          : message ||
              t("rightPanel.fileViewerSaveError", {
                defaultValue: "Failed to save file",
              }),
      );
      if (/\[SSH_FILE_CONFLICT\]/.test(message)) {
        void persistRemoteDraft("conflict").catch(() => {
          // Preserve the editor even when local draft persistence is unavailable.
        });
      }
    } finally {
      setSaving(false);
    }
  }, [
    dirty,
    saving,
    isSsh,
    sshSessionId,
    sshWorkspaceRoot,
    filePath,
    content,
    canPersistRemoteDraft,
    getEditorText,
    persistRemoteDraft,
    t,
    sshWorkspaceId,
  ]);

  useEffect(() => {
    if (!canPersistRemoteDraft || !sshSessionId) {
      return;
    }
    return window.snow.onSshProfileConnection((connection) => {
      if (connection.profileId !== sshSessionId) {
        return;
      }
      if (connection.status !== "connected") {
        sawSshDisconnectRef.current = true;
        return;
      }
      if (sawSshDisconnectRef.current && dirty && draftStatus === "pending") {
        sawSshDisconnectRef.current = false;
        void handleSave();
      } else if (connection.status === "connected") {
        sawSshDisconnectRef.current = false;
      }
    });
  }, [canPersistRemoteDraft, dirty, draftStatus, handleSave, sshSessionId]);

  useEffect(() => {
    sawSshDisconnectRef.current = false;
  }, [sshSessionId]);

  // ===== 外部修改自动刷新 =====
  // 本地文件由 Rust 端 notify 监听（非轮询，写临时文件 + 改名的原子保存也能捕获），
  // 变更后只替换内容、不重建滚动容器，因此滚动位置与折叠状态保持不变。
  useEffect(() => {
    if (isSsh || virtualSourceRef.current) {
      return;
    }
    let disposed = false;
    let reading = false;
    let pending = false;

    // 读取磁盘内容并原地应用；读取期间再次收到事件则排队重读一次。
    const reloadContent = async (): Promise<void> => {
      const next = await window.snow.readFileContent(filePath);
      if (disposed) {
        return;
      }
      const current = contentRef.current;
      // 内容未变（自身保存或无关事件）时不重渲染。
      if (!current || next.content === current.content) {
        return;
      }
      if (editModeRef.current && dirtyRef.current) {
        // 有未保存修改：不覆盖，提示用户重新加载。
        setExternalChange(next);
        return;
      }
      applyExternalContent(next);
    };

    // 结构化预览：保持当前工作表 / 数据表重新生成；已缓存的抽取文本在
    // 文本视图下原地刷新，预览视图下作废，下次切换时重新抽取。
    // Office 文档：自身保存触发的变更（摘要一致）忽略；有未保存修改时只提示，
    // 由用户决定是否重新加载；否则重新挂载编辑器打开磁盘上的新内容。
    const reloadPreview = async (): Promise<void> => {
      const next = await window.snow.readFilePreview(
        filePath,
        previewSectionRef.current,
      );
      if (disposed || next.status !== "ready") {
        return;
      }
      if (isOfficeDocumentKind(next.kind)) {
        if (next.digest === officeDigestRef.current) {
          return;
        }
        if (dirtyRef.current) {
          setOfficePendingPreview(next);
          return;
        }
        officeDigestRef.current = next.digest;
        setOfficeEpoch((epoch) => epoch + 1);
      }
      setPreview(next);
      setPreviewFailure(null);
      if (!contentRef.current) {
        return;
      }
      if (previewModeRef.current === "text") {
        await reloadContent();
      } else {
        setContent(null);
      }
    };

    const reload = (): void => {
      if (disposed) {
        return;
      }
      if (reading) {
        pending = true;
        return;
      }
      reading = true;
      const task = previewRef.current ? reloadPreview() : reloadContent();
      void task
        .catch(() => {
          // 文件被删除或暂时不可读：保留当前内容。
        })
        .finally(() => {
          reading = false;
          if (pending) {
            pending = false;
            reload();
          }
        });
    };

    void window.snow.watchFile(filePath).catch(() => {
      // 监听不可用（如目录权限不足）时保留手动刷新。
    });
    const unsubscribe = window.snow.onFileChanged((changedPath) => {
      if (disposed || changedPath !== filePath) {
        return;
      }
      reload();
    });
    return () => {
      disposed = true;
      unsubscribe();
      void window.snow.unwatchFile(filePath).catch(() => {
        // 取消订阅失败不影响后续清理。
      });
    };
  }, [applyExternalContent, filePath, isSsh]);

  // Markdown 预览中点击文件链接（相对路径/绝对路径）：解析为绝对路径后
  // 通过 open-file 事件在右侧面板新建文件阅读器 tab，替代 Electron 默认
  // 导航（渲染进程导航到相对 URL 会导致黑屏）。
  const handleFileLinkClick = useCallback(
    (href: string) => {
      let decoded: string;
      try {
        decoded = decodeURIComponent(href);
      } catch {
        decoded = href;
      }
      const resolved = resolveHrefPath(filePath, decoded);
      if (!resolved) {
        return;
      }
      // 先确认路径存在：目录在资源管理器中定位，本地 Office / PDF 等文档
      // 交给系统默认应用，其余在文件阅读器中打开。
      const focusLine = resolved.line;
      if (!isSsh) {
        void window.snow
          .resolveFileLink(null, resolved.path)
          .then((entry) => {
            if (entry) {
              openResolvedLocalEntry(entry, focusLine);
            }
          })
          .catch((error: unknown) => {
            console.error("Failed to resolve markdown file link", error);
          });
        return;
      }
      if (sshWorkspaceRoot) {
        void window.snow
          .sshResolveFileLink(sshWorkspaceRoot, resolved.path)
          .then((entry) => {
            if (entry) {
              openResolvedRemoteEntry(
                entry,
                {
                  workspacePath: sshWorkspaceRoot,
                  directoryId: sshWorkspaceId,
                  sshSessionId,
                },
                focusLine,
              );
            }
          })
          .catch((error: unknown) => {
            console.error("Failed to resolve remote markdown file link", error);
          });
        return;
      }
      rightPanelEvents.emit("open-file", {
        filePath: resolved.path,
        isSsh,
        sshSessionId,
        sshWorkspaceId,
        focusLine,
      });
    },
    [filePath, isSsh, sshSessionId, sshWorkspaceRoot, sshWorkspaceId],
  );

  // 编辑器内 Ctrl/Cmd+S（Esc 由编辑器直接调用 handleExitEditMode）。
  const handleEditorSave = useCallback(() => {
    if (dirtyRef.current && !saving) {
      void handleSave();
    }
  }, [saving, handleSave]);

  // ===== 文内搜索逻辑 =====

  const canSearch =
    content != null &&
    !showPreviewLayout &&
    !content.isBinary &&
    !content.isImage &&
    // markdown 渲染预览没有可定位的文本节点，搜索仅源码视图可用。
    !(isMarkdown && mdMode === "preview");

  // 搜索目标：编辑模式搜 editedContent，查看模式搜已加载内容。
  const searchTarget = useMemo(() => {
    if (!canSearch || content == null) return "";
    return editMode ? editedContent : content.content;
  }, [canSearch, content, editMode, editedContent]);

  // 不区分大小写的折叠文本按内容缓存：超大文件下每次输入都折叠会明显卡顿，
  // 仅在搜索打开且存在非空查询词时才按需生成，避免打开搜索框瞬间克隆大字符串。
  const searchHaystack = useMemo(() => {
    if (!searchOpen || searchQuery.length === 0) return "";
    return searchCaseSensitive ? searchTarget : searchTarget.toLowerCase();
  }, [searchCaseSensitive, searchOpen, searchQuery.length, searchTarget]);

  const searchMatches = useMemo<SearchMatch[]>(() => {
    if (!searchOpen || searchQuery.length === 0 || searchTarget.length === 0) {
      return [];
    }
    const needle = searchCaseSensitive
      ? searchQuery
      : searchQuery.toLowerCase();
    const matches: SearchMatch[] = [];
    let from = 0;

    const activeIndex = editMode ? null : lineIndex;
    if (activeIndex && activeIndex.total > 0) {
      const { starts, total } = activeIndex;
      while (matches.length < SEARCH_MATCH_LIMIT) {
        const found = searchHaystack.indexOf(needle, from);
        if (found === -1) break;
        // 在 starts 上二分查找所在行号及行首位置：O(log N) 代替 O(N) 线性扫描
        let lo = 1;
        let hi = total;
        let line = 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (starts[mid - 1] <= found) {
            line = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        const lineStart = starts[line - 1];
        matches.push({
          start: found,
          end: found + needle.length,
          line,
          lineStart,
        });
        from = found + needle.length;
      }
      return matches;
    }

    let lineStart = 0;
    let line = 1;
    let newline = searchTarget.indexOf("\n", lineStart);
    while (matches.length < SEARCH_MATCH_LIMIT) {
      const found = searchHaystack.indexOf(needle, from);
      if (found === -1) break;
      while (newline !== -1 && newline < found) {
        line += 1;
        lineStart = newline + 1;
        newline = searchTarget.indexOf("\n", lineStart);
      }
      matches.push({
        start: found,
        end: found + needle.length,
        line,
        lineStart,
      });
      from = found + needle.length;
    }
    return matches;
  }, [
    editMode,
    lineIndex,
    searchCaseSensitive,
    searchHaystack,
    searchOpen,
    searchQuery,
    searchTarget,
  ]);

  // 匹配集变化：有锚点则落在锚点后第一个命中，否则夹紧当前索引。
  useEffect(() => {
    if (searchMatches.length === 0) {
      setSearchIndex(0);
      return;
    }
    const anchor = searchAnchorRef.current;
    if (anchor != null) {
      searchAnchorRef.current = null;
      const anchored = searchMatches.findIndex((m) => m.end > anchor);
      setSearchIndex(anchored === -1 ? 0 : anchored);
      return;
    }
    setSearchIndex((prev) => (prev >= searchMatches.length ? 0 : prev));
  }, [searchMatches]);

  const focusSearchInput = useCallback(() => {
    requestAnimationFrame(() => {
      const input = searchInputRef.current;
      if (input) {
        input.focus();
        input.select();
      }
    });
  }, []);

  // 作用域接管的局部 handler：打开（或重新聚焦）文内搜索。
  // 编辑模式下若编辑器存在短单行选区，以其作为初始查询。
  const openLocalSearch = useCallback(() => {
    // markdown 预览模式无行号/文本节点定位，打开搜索时自动切回源码视图。
    if (isMarkdown && mdMode !== "code") {
      setMdMode("code");
    }
    const editor = editMode ? editorRef.current : null;
    if (editor) {
      const { from, to } = editor.getSelection();
      searchAnchorRef.current = from;
      if (to > from && to - from <= SEARCH_SEED_MAX_LENGTH) {
        const selected = editor.getSelectedText();
        if (!selected.includes("\n")) {
          setSearchQuery(selected);
        }
      }
    } else {
      searchAnchorRef.current = null;
    }
    searchNavTickRef.current += 1;
    setSearchOpen(true);
    focusSearchInput();
  }, [editMode, focusSearchInput, isMarkdown, mdMode]);

  // 拦截条件：焦点位于本文件查看器内（含搜索栏自身）。
  const shouldInterceptOpenSearch = useCallback(() => {
    const root = rootRef.current;
    const active = document.activeElement;
    return root != null && active != null && root.contains(active);
  }, []);

  useEffect(() => {
    return registerScopedHandler(
      "openSearch",
      openLocalSearch,
      shouldInterceptOpenSearch,
    );
  }, [registerScopedHandler, openLocalSearch, shouldInterceptOpenSearch]);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    if (editMode) {
      requestAnimationFrame(() => editorRef.current?.focus());
    } else {
      // 焦点回到代码区，Ctrl/Cmd+F 仍由本实例接管。
      requestAnimationFrame(() => viewerRef.current?.focus());
    }
  }, [editMode]);

  const goRelative = useCallback(
    (delta: number) => {
      if (searchMatches.length === 0) return;
      searchNavTickRef.current += 1;
      setSearchIndex((prev) => {
        const total = searchMatches.length;
        return (prev + delta + total) % total;
      });
    },
    [searchMatches.length],
  );

  // 搜索栏按键：容器带 data-local-shortcuts，全局快捷键引擎不介入。
  // IME 组合输入（如中文候选词）期间的 Enter/Esc 属于输入法操作，必须
  // 放行给 IME，否则候选词无法上屏（表现为无法输入中文搜索）。
  const handleSearchBarKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (isImeComposing(event)) {
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeSearch();
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        goRelative(event.shiftKey ? -1 : 1);
        return;
      }
      const mod = event.ctrlKey || event.metaKey;
      if (mod && (event.key === "f" || event.key === "F")) {
        event.preventDefault();
        searchInputRef.current?.select();
      }
    },
    [closeSearch, goRelative],
  );

  // 当前匹配滚动入视：编辑模式仅在显式导航时重设选区（避免覆盖用户光标），
  // 查看模式直接滚动到命中位置（编辑器会先展开所在折叠区域）。
  useEffect(() => {
    if (!searchOpen || searchMatches.length === 0) return;
    const match =
      searchMatches[Math.min(searchIndex, searchMatches.length - 1)];
    if (!match) return;
    const navigated =
      searchNavTickRef.current !== lastHandledNavTickRef.current;
    if (navigated) {
      lastHandledNavTickRef.current = searchNavTickRef.current;
    }
    if (editMode) {
      if (navigated) editorRef.current?.select(match.start, match.end);
      return;
    }
    viewerRef.current?.scrollToPos(match.start);
  }, [editMode, searchIndex, searchMatches, searchOpen]);

  // 搜索命中标记：交给编辑器装饰层，只渲染视口内的标记。
  const searchMarks = useMemo<CodeSearchMarks>(
    () =>
      searchOpen && searchMatches.length > 0
        ? {
            matches: searchMatches,
            current: searchIndex,
            limit: SEARCH_MARK_RENDER_LIMIT,
          }
        : null,
    [searchIndex, searchMatches, searchOpen],
  );

  // 审阅标注行高亮：转成编辑器的行装饰。
  const reviewMarks = useMemo<CodeReviewMark[]>(
    () =>
      Object.values(reviewHighlights).map((highlight) => ({
        startLine: highlight.location.startLine,
        endLine: highlight.location.endLine,
        colorIndex: highlight.colorIndex,
      })),
    [reviewHighlights],
  );

  const handleViewerSelection = (): void => {
    setReviewCandidate(captureReview());
  };

  const buildMenuItems = (): ContextMenuItem[] => {
    const items: ContextMenuItem[] = [];
    if (!virtualSource) {
      items.push({
        id: "add-to-session",
        label: t("rightPanel.addToConversation", {
          defaultValue: "Add to conversation",
        }),
        icon: <FileInput size={13} strokeWidth={1.8} />,
        onClick: addFileToSession,
      });
    }
    if (canReview && showCodeView && reviewCandidate) {
      const anchor = reviewCandidate;
      items.push({
        id: "file-review-add",
        label: t("fileReview.add"),
        icon: <MessageSquarePlus size={13} strokeWidth={1.8} />,
        onClick: () => addReview(anchor),
      });
    }
    const selected = getSelectedText().trim();
    if (selected) {
      items.push({
        id: "copy",
        label: t("rightPanel.copy", { defaultValue: "Copy" }),
        icon: <Copy size={13} strokeWidth={1.8} />,
        onClick: () => {
          setContextMenu(null);
          void window.snow.writeClipboardText(selected).catch(() => {
            // 剪贴板写入失败时静默忽略。
          });
        },
      });
    }
    items.push({
      id: "copy-path",
      label: t("rightPanel.copyPath", { defaultValue: "Copy Path" }),
      icon: <CopySlash size={13} strokeWidth={1.8} />,
      onClick: () => {
        setContextMenu(null);
        void window.snow.writeClipboardText(filePath).catch(() => {
          // 剪贴板写入失败时静默忽略。
        });
      },
    });
    if (onOpenTerminal && !isSsh) {
      items.push({
        id: "open-terminal",
        label: t("rightPanel.openInTerminal", {
          defaultValue: "Open in Terminal",
        }),
        icon: <TerminalIcon size={13} strokeWidth={1.8} />,
        onClick: () => {
          setContextMenu(null);
          const lastSep = Math.max(
            filePath.lastIndexOf("/"),
            filePath.lastIndexOf("\\"),
          );
          const dir = lastSep === -1 ? filePath : filePath.slice(0, lastSep);
          onOpenTerminal(dir);
        },
      });
    }
    return items;
  };

  // 查看模式与编辑模式共用 CodeMirror：只渲染视口内的行，滚动、折叠与复制由编辑器负责。
  const renderCodeBlock = () => (
    <CodeViewer
      key={`${filePath}:${focusRequest ?? 0}`}
      ref={viewerRef}
      text={content?.content ?? ""}
      language={getLanguageFromFileName(fileName)}
      search={searchMarks}
      reviewMarks={reviewMarks}
      focusLine={focusLine ?? null}
      focusRequest={focusRequest ?? null}
      foldRegions={foldRegions}
      onSelectionChange={handleViewerSelection}
    />
  );

  const renderEditBlock = () => (
    <CodeEditor
      key={filePath}
      ref={editorRef}
      initialText={editedContent}
      language={getLanguageFromFileName(fileName)}
      autoFocus={editAutoFocus}
      search={searchMarks}
      focusLine={focusLine ?? null}
      focusRequest={focusRequest ?? null}
      onChange={handleEditorChange}
      onSave={handleEditorSave}
      onEscape={handleExitEditMode}
    />
  );

  if (loading) {
    return (
      <div className="file-viewer">
        <div className="file-viewer-header">
          <span className="file-viewer-file-name" title={filePath}>
            {fileName}
          </span>
        </div>
        <div className="file-viewer-loading">
          <Loader2 className="spin" size={20} />
        </div>
      </div>
    );
  }

  const isLocalFile = !isSsh && !virtualSource;

  /** 结构化预览 / 抽取文本视图切换（仅可抽取文本的文档显示）。 */
  const renderPreviewModeToggle = (): React.JSX.Element | null =>
    preview?.textAvailable ? (
      <div className="file-viewer-svg-toggle">
        <button
          type="button"
          className={`file-viewer-toggle-btn ${
            previewMode === "preview" ? "active" : ""
          }`}
          onClick={handleShowStructuredPreview}
          title={t("rightPanel.filePreview.modePreview")}
          aria-label={t("rightPanel.filePreview.modePreview")}
        >
          <Eye size={13} />
        </button>
        <button
          type="button"
          className={`file-viewer-toggle-btn ${
            previewMode === "text" ? "active" : ""
          }`}
          onClick={handleShowExtractedText}
          title={t("rightPanel.filePreview.modeText")}
          aria-label={t("rightPanel.filePreview.modeText")}
        >
          <FileText size={13} />
        </button>
      </div>
    ) : null;

  if (unavailable) {
    return (
      <div className="file-viewer">
        <div className="file-viewer-header">
          <span className="file-viewer-file-name" title={filePath}>
            {fileName}
          </span>
        </div>
        <div className="file-viewer-body">
          <PreviewUnavailable
            {...unavailable}
            fileName={fileName}
            filePath={filePath}
            local={isLocalFile}
          />
        </div>
      </div>
    );
  }

  if (showPreviewLayout && preview) {
    const activeSection =
      previewSection ??
      preview.grid?.name ??
      preview.sheets[0] ??
      preview.tables[0]?.name ??
      "";
    const officeKind = isOfficeDocumentKind(preview.kind) ? preview.kind : null;
    const officeEditing =
      officeKind != null && previewMode === "preview" && !previewFailure;
    return (
      <div className="file-viewer">
        <div className="file-viewer-header">
          <span className="file-viewer-file-name" title={filePath}>
            {fileName}
          </span>
          <span className="file-viewer-file-size">
            {formatSize(preview.size)}
          </span>
          {officeKind == null ? (
            <span className="file-viewer-edit-status">
              {t("rightPanel.fileViewerReadOnlyPreview")}
            </span>
          ) : officeEditing ? (
            <span
              className={`file-viewer-edit-status ${dirty ? "dirty" : ""} ${
                savedAt ? "saved" : ""
              }`}
            >
              {dirty
                ? t("rightPanel.fileViewerUnsaved", {
                    defaultValue: "Unsaved",
                  })
                : savedAt
                  ? t("rightPanel.fileViewerSaved", {
                      defaultValue: "Saved",
                    })
                  : t("rightPanel.fileViewerEditing", {
                      defaultValue: "Editing",
                    })}
            </span>
          ) : null}
          {renderPreviewModeToggle()}
          {officeEditing ? (
            <button
              type="button"
              className={`file-viewer-save-btn ${dirty ? "dirty" : ""}`}
              onClick={() => void handleOfficeSave()}
              disabled={!dirty || saving}
              title={`${t("rightPanel.fileViewerSave", {
                defaultValue: "Save",
              })} (${keyToDisplay("mod+s")})`}
            >
              {saving ? (
                <Loader2 className="spin" size={13} />
              ) : (
                <Save size={13} />
              )}
            </button>
          ) : null}
        </div>
        {officeEditing && saveError ? (
          <div className="file-viewer-save-error">
            <AlertCircle size={14} />
            <span>{saveError}</span>
          </div>
        ) : null}
        {officeEditing && officePendingPreview ? (
          <div className="file-viewer-external-change">
            <AlertCircle size={14} />
            <span className="file-viewer-external-change-text">
              {t("rightPanel.fileViewerExternalChange", {
                defaultValue: "This file was changed on disk.",
              })}
            </span>
            <button
              type="button"
              className="file-viewer-external-reload"
              onClick={() => applyOfficePreview(officePendingPreview)}
            >
              {t("rightPanel.fileViewerExternalReload", {
                defaultValue: "Reload",
              })}
            </button>
            <button
              type="button"
              className="file-viewer-external-dismiss"
              onClick={() => setOfficePendingPreview(null)}
              title={t("rightPanel.fileViewerExternalDismiss", {
                defaultValue: "Dismiss",
              })}
            >
              <X size={13} />
            </button>
          </div>
        ) : null}
        <div className="file-viewer-body" ref={bindViewerZoom}>
          {previewMode === "text" ? (
            textError && !textLoading ? (
              <PreviewUnavailable
                reason="parse_failed"
                kind={preview.kind}
                size={preview.size}
                detail={textError}
                fileName={fileName}
                filePath={filePath}
                local={isLocalFile}
              />
            ) : (
              <div className="file-viewer-loading">
                <Loader2 className="spin" size={20} />
              </div>
            )
          ) : previewFailure ? (
            <PreviewUnavailable
              {...previewFailure}
              fileName={fileName}
              filePath={filePath}
              local={isLocalFile}
            />
          ) : officeKind != null && preview.data ? (
            <OfficeEditorView
              key={`${filePath}:${officeEpoch}`}
              ref={officeEditorRef}
              kind={officeKind}
              data={preview.data}
              fileName={fileName}
              onChange={handleOfficeChange}
              onSaveRequest={handleOfficeSaveRequest}
              onError={handleOfficeError}
            />
          ) : (
            <FilePreviewView
              preview={preview}
              activeSection={activeSection}
              loadingSection={loadingSection}
              onSelectSection={handleSelectSection}
            />
          )}
        </div>
      </div>
    );
  }

  if (!content) {
    return (
      <div className="file-viewer">
        <div className="file-viewer-header">
          <span className="file-viewer-file-name" title={filePath}>
            {fileName}
          </span>
        </div>
        <div className="file-viewer-empty">
          <FileText size={20} />
          <span>
            {t("rightPanel.fileViewerEmpty", {
              defaultValue: "No content to display",
            })}
          </span>
        </div>
      </div>
    );
  }

  const isSvg = content.isSvg;
  const isImage = content.isImage;
  const isBinary = content.isBinary && !isImage;
  const canEdit = isEditable(content);

  return (
    <div
      className="file-viewer"
      ref={rootRef}
      tabIndex={-1}
      onContextMenu={(e) => {
        // 编辑模式放行浏览器原生菜单（保留 textarea 的复制/粘贴/剪切）。
        if (
          editMode ||
          (e.target instanceof Element &&
            e.target.closest(".file-review-panel"))
        ) {
          return;
        }
        e.preventDefault();
        setReviewCandidate(captureReview());
        setSelectionAnchor(captureSessionSelection());
        setContextMenu({ x: e.clientX, y: e.clientY });
      }}
    >
      <div className="file-viewer-header">
        <span className="file-viewer-file-name" title={filePath}>
          {fileName}
        </span>
        <span className="file-viewer-file-size">
          {formatSize(content.size)}
        </span>
        {isReadOnlyPreview(content) ? (
          <span
            className="file-viewer-edit-status"
            title={t(
              content.mimeType === "application/x-snow-document-text"
                ? "rightPanel.fileViewerDocumentPreviewHint"
                : "rightPanel.fileViewerTextPreviewHint",
            )}
          >
            {t("rightPanel.fileViewerReadOnlyPreview")}
          </span>
        ) : null}
        {renderPreviewModeToggle()}
        {editMode ? (
          <span
            className={`file-viewer-edit-status ${dirty ? "dirty" : ""} ${
              savedAt ? "saved" : ""
            }`}
          >
            {dirty
              ? t("rightPanel.fileViewerUnsaved", {
                  defaultValue: "Unsaved",
                })
              : savedAt
                ? saveGuarantee === "strong_atomic"
                  ? t("rightPanel.fileViewerSavedStrongAtomic", {
                      defaultValue: "Saved (strong atomic)",
                    })
                  : saveGuarantee === "atomic_best_effort"
                    ? t("rightPanel.fileViewerSavedAtomicBestEffort", {
                        defaultValue: "Saved (atomic best effort)",
                      })
                    : saveGuarantee === "compatibility"
                      ? t("rightPanel.fileViewerSavedCompatibility", {
                          defaultValue: "Saved (compatibility mode)",
                        })
                      : t("rightPanel.fileViewerSaved", {
                          defaultValue: "Saved",
                        })
                : t("rightPanel.fileViewerEditing", {
                    defaultValue: "Editing",
                  })}
          </span>
        ) : null}
        {isSvg && (
          <div className="file-viewer-svg-toggle">
            <button
              type="button"
              className={`file-viewer-toggle-btn ${
                svgMode === "image" ? "active" : ""
              }`}
              onClick={() => setSvgMode("image")}
              title={t("rightPanel.svgImageMode", {
                defaultValue: "View as image",
              })}
            >
              <ImageIcon size={13} />
            </button>
            <button
              type="button"
              className={`file-viewer-toggle-btn ${
                svgMode === "code" ? "active" : ""
              }`}
              onClick={() => setSvgMode("code")}
              title={t("rightPanel.svgCodeMode", {
                defaultValue: "View as code",
              })}
            >
              <Code2 size={13} />
            </button>
          </div>
        )}
        {isMarkdown && !editMode && (
          <div className="file-viewer-svg-toggle">
            <button
              type="button"
              className={`file-viewer-toggle-btn ${
                mdMode === "preview" ? "active" : ""
              }`}
              onClick={() => {
                setSearchOpen(false);
                setMdMode("preview");
              }}
              title={t("rightPanel.mdPreviewMode", {
                defaultValue: "Render preview",
              })}
            >
              <Eye size={13} />
            </button>
            <button
              type="button"
              className={`file-viewer-toggle-btn ${
                mdMode === "code" ? "active" : ""
              }`}
              onClick={() => {
                setSearchOpen(false);
                setMdMode("code");
              }}
              title={t("rightPanel.mdSourceMode", {
                defaultValue: "View source",
              })}
            >
              <Code2 size={13} />
            </button>
          </div>
        )}
        {!content.isBinary && (
          <button
            type="button"
            className={`file-viewer-copy-btn ${copied ? "copied" : ""}`}
            onClick={handleCopy}
            title={t("rightPanel.copy", { defaultValue: "Copy" })}
          >
            <Copy size={13} />
          </button>
        )}
        {isSsh && sshSessionId && !editMode ? (
          <button
            type="button"
            className="file-viewer-action-btn"
            title={t("rightPanel.fileViewerRefresh", {
              defaultValue: "Refresh",
            })}
            aria-label={t("rightPanel.fileViewerRefresh", {
              defaultValue: "Refresh",
            })}
            onClick={() => void handleRefreshRemote()}
            disabled={refreshing}
          >
            {refreshing ? (
              <Loader2 className="spin" size={13} />
            ) : (
              <RefreshCw size={13} />
            )}
          </button>
        ) : null}
        {isSsh && sshWorkspaceId ? (
          <button
            type="button"
            className="file-viewer-action-btn"
            title={t("rightPanel.downloadRemoteFileHint")}
            aria-label={t("rightPanel.downloadRemoteFile")}
            onClick={handleDownloadRemote}
          >
            <Download size={13} />
          </button>
        ) : null}
        {canReview && !editMode ? (
          <>
            <button
              type="button"
              className="file-viewer-action-btn"
              title={t("fileReview.title")}
              aria-label={t("fileReview.title")}
              aria-pressed={reviewOpen}
              onClick={() => {
                setReviewOpen(!reviewOpen);
                if (isMarkdown) setMdMode("code");
                if (reviewOpen) {
                  setReviewSelection(null);
                  setReviewHighlights({});
                  setReviewScroll(null);
                }
              }}
            >
              <MessageSquare size={13} />
            </button>
            <button
              type="button"
              className="file-viewer-action-btn"
              title={t(
                reviewCandidate ? "fileReview.add" : "fileReview.selectHint",
              )}
              aria-label={t("fileReview.add")}
              disabled={!showCodeView || !reviewCandidate}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => addReview(reviewCandidate)}
            >
              <MessageSquarePlus size={13} />
            </button>
          </>
        ) : null}
        {canEdit ? (
          editMode ? (
            <>
              <button
                type="button"
                className="file-viewer-action-btn"
                onClick={handleExitEditMode}
                disabled={saving}
                title={t("rightPanel.fileViewerExitEdit", {
                  defaultValue: "Exit edit mode (Esc)",
                })}
              >
                <Eye size={13} />
              </button>
              <button
                type="button"
                className={`file-viewer-save-btn ${dirty ? "dirty" : ""}`}
                onClick={handleSave}
                disabled={!dirty || saving}
                title={`${t("rightPanel.fileViewerSave", {
                  defaultValue: "Save",
                })} (${keyToDisplay("mod+s")})`}
              >
                {saving ? (
                  <Loader2 className="spin" size={13} />
                ) : (
                  <Save size={13} />
                )}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="file-viewer-action-btn"
              onClick={handleEnterEditMode}
              title={t("rightPanel.fileViewerEdit", {
                defaultValue: "Edit file",
              })}
            >
              <Pencil size={13} />
            </button>
          )
        ) : null}
      </div>
      {saveError ? (
        <div className="file-viewer-save-error">
          <AlertCircle size={14} />
          <span>{saveError}</span>
        </div>
      ) : null}
      {externalChange ? (
        <div className="file-viewer-external-change">
          <AlertCircle size={14} />
          <span className="file-viewer-external-change-text">
            {t("rightPanel.fileViewerExternalChange", {
              defaultValue: "This file was changed on disk.",
            })}
          </span>
          <button
            type="button"
            className="file-viewer-external-reload"
            onClick={() => applyExternalContent(externalChange)}
          >
            {t("rightPanel.fileViewerExternalReload", {
              defaultValue: "Reload",
            })}
          </button>
          <button
            type="button"
            className="file-viewer-external-dismiss"
            onClick={() => setExternalChange(null)}
            title={t("rightPanel.fileViewerExternalDismiss", {
              defaultValue: "Dismiss",
            })}
          >
            <X size={13} />
          </button>
        </div>
      ) : null}
      {searchOpen && canSearch ? (
        <div
          className="file-viewer-search-bar"
          data-local-shortcuts
          onKeyDown={handleSearchBarKeyDown}
        >
          <div className="file-viewer-search-input-wrap">
            <Search size={13} className="file-viewer-search-input-icon" />
            <input
              ref={searchInputRef}
              className="file-viewer-search-input"
              type="text"
              value={searchQuery}
              onChange={(event) => {
                searchNavTickRef.current += 1;
                setSearchQuery(event.target.value);
              }}
              placeholder={t("rightPanel.fileSearchPlaceholder", {
                defaultValue: "Search in file",
              })}
              spellCheck={false}
              autoFocus
            />
          </div>
          <button
            type="button"
            className={`file-viewer-search-case${
              searchCaseSensitive ? " active" : ""
            }`}
            onClick={() => setSearchCaseSensitive((prev) => !prev)}
            title={t("rightPanel.fileSearchMatchCase", {
              defaultValue: "Match case",
            })}
          >
            <CaseSensitive size={14} />
          </button>
          <span
            className={`file-viewer-search-count${
              searchQuery.length > 0 && searchMatches.length === 0
                ? " no-result"
                : ""
            }`}
          >
            {searchQuery.length > 0
              ? searchMatches.length === 0
                ? t("rightPanel.fileSearchNoResult", {
                    defaultValue: "No results",
                  })
                : `${searchIndex + 1}/${
                    searchMatches.length >= SEARCH_MATCH_LIMIT
                      ? `${SEARCH_MATCH_LIMIT}+`
                      : searchMatches.length
                  }`
              : ""}
          </span>
          <button
            type="button"
            className="file-viewer-action-btn"
            onClick={() => goRelative(-1)}
            disabled={searchMatches.length === 0}
            title={t("rightPanel.fileSearchPrevious", {
              defaultValue: "Previous match (Shift+Enter)",
            })}
          >
            <ChevronUp size={14} />
          </button>
          <button
            type="button"
            className="file-viewer-action-btn"
            onClick={() => goRelative(1)}
            disabled={searchMatches.length === 0}
            title={t("rightPanel.fileSearchNext", {
              defaultValue: "Next match (Enter)",
            })}
          >
            <ChevronDown size={14} />
          </button>
          <button
            type="button"
            className="file-viewer-action-btn"
            onClick={closeSearch}
            title={t("rightPanel.fileSearchClose", {
              defaultValue: "Close search (Esc)",
            })}
          >
            <X size={13} />
          </button>
        </div>
      ) : null}
      <div
        className={`file-viewer-workspace${reviewOpen && canReview && !editMode ? " file-viewer-workspace--review" : ""}${reviewResizing ? " file-viewer-workspace--resizing" : ""}`}
        ref={workspaceRef}
        style={
          {
            ...(reviewPanelWidth != null
              ? { "--file-review-panel-width": `${reviewPanelWidth}px` }
              : {}),
            ...(reviewPanelHeight != null
              ? { "--file-review-panel-height": `${reviewPanelHeight}px` }
              : {}),
          } as React.CSSProperties
        }
      >
        <div className="file-viewer-body" ref={bindViewerZoom}>
          {isImage && !isSvg && (
            <div className="file-viewer-image-container">
              <img
                src={`data:${content.mimeType};base64,${content.content}`}
                alt={fileName}
                className="file-viewer-image"
              />
            </div>
          )}
          {isSvg && svgMode === "image" && (
            <div className="file-viewer-image-container">
              <img
                src={`data:image/svg+xml;utf8,${encodeURIComponent(
                  content.content,
                )}`}
                alt={fileName}
                className="file-viewer-image"
              />
            </div>
          )}
          {isSvg && svgMode === "code" && renderCodeBlock()}
          {isBinary && (
            <PreviewUnavailable
              reason="unsupported"
              kind=""
              size={content.size}
              fileName={fileName}
              filePath={filePath}
              local={isLocalFile}
            />
          )}
          {!content.isBinary && !isImage && editMode && renderEditBlock()}
          {!content.isBinary &&
            !isImage &&
            !editMode &&
            isMarkdown &&
            mdMode === "preview" && (
              <MarkdownBlock
                className="file-viewer-markdown ai-message"
                content={content.content}
                rawHtml
                imageBaseDir={markdownImageBaseDir}
                onFileLinkClick={handleFileLinkClick}
              />
            )}
          {!content.isBinary &&
            !isImage &&
            !editMode &&
            !(isMarkdown && mdMode === "preview") &&
            renderCodeBlock()}
        </div>
        {reviewOpen && canReview && reviewIndex && !editMode ? (
          <>
            <div
              className={`file-review-resizer${reviewResizing ? " dragging" : ""}`}
              role="separator"
              aria-orientation={reviewStacked ? "horizontal" : "vertical"}
              onPointerDown={
                reviewStacked
                  ? handleReviewResizeStartY
                  : handleReviewResizeStart
              }
            />
            <FileReviewPanel
              key={`${reviewSourceKey}:${filePath}`}
              sourceKey={reviewSourceKey}
              filePath={filePath}
              index={reviewIndex}
              representation={reviewRepresentation}
              selection={reviewSelection}
              highlights={reviewHighlights}
              onCancelSelection={() => setReviewSelection(null)}
              onToggleLocate={(id, location) => {
                setMdMode("code");
                setSearchOpen(false);
                toggleReviewHighlight(id, location);
              }}
              onClose={() => {
                setReviewOpen(false);
                setReviewSelection(null);
                setReviewHighlights({});
                setReviewScroll(null);
              }}
            />
          </>
        ) : null}
      </div>
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={buildMenuItems()}
          onClose={() => setContextMenu(null)}
        />
      )}
    </div>
  );
}
