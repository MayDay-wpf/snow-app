import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Database,
  Download,
  FileText,
  Film,
  FolderOpen,
  FolderPlus,
  Image as ImageIcon,
  Layers,
  Loader2,
  MoreVertical,
  Pencil,
  Play,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  Trash2,
  Upload,
  Volume2,
  X,
} from "lucide-react";
import { useI18n } from "../../i18n";
import { CustomSelect } from "../common/CustomSelect";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { FormDialog } from "../common/FormDialog";
import { ContextMenu } from "../common/ContextMenu";
import type { ContextMenuItem } from "../common/ContextMenu";
import {
  usePublishSettingsPageActions,
  type SettingsPageAction,
} from "../TopBar/settingsPageActionsStore";
import type { ImageAlbumRecord, ImageLibraryRecord } from "../../../preload";
import {
  dispatchDrawingReference,
  IMAGE_LIBRARY_CHANGED_EVENT,
} from "../../utils/drawingReferenceBus";
import { copyImageToClipboard } from "../../utils/imageClipboard";
import { libraryMediaUrl } from "../../utils/pluginMediaUrl";
import {
  dispatchChatInputImages,
  dispatchChatInputMedia,
} from "../../utils/chatInputInsertBus";
import { MAX_INLINE_MEDIA_BYTES } from "../../../shared/nativeTools";
import {
  buildKeyframeImageName,
  extractVideoKeyframes,
} from "../../utils/videoKeyframeExtractor";

const formatMediaDuration = (totalSeconds: number): string => {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return "";
  const secs = Math.floor(totalSeconds);
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
};

type ImageLibraryPanelProps = {
  onNavigateToConversation?: (target: {
    conversationId: string;
    directoryId: string;
  }) => Promise<unknown> | void;
  onSwitchToChat?: () => void;
};

const LazyVideoThumb = ({
  streamUrl,
  durationLabel,
  onDuration,
}: {
  streamUrl: string;
  durationLabel: string;
  onDuration: (durationSeconds: number) => void;
}): React.JSX.Element => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [inView, setInView] = useState(
    () => typeof IntersectionObserver === "undefined",
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          setInView(entry.isIntersecting);
        }
      },
      { rootMargin: "200px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <div ref={containerRef} className="media-library-video-thumb">
      {inView ? (
        <video
          className="media-library-card-video"
          muted
          playsInline
          preload="metadata"
          src={`${streamUrl}#t=0.1`}
          onLoadedMetadata={(event) => {
            const dur = event.currentTarget.duration;
            if (Number.isFinite(dur) && dur > 0) {
              onDuration(dur);
            }
          }}
        />
      ) : null}
      <span className="media-library-video-play-badge" aria-hidden="true">
        <Play size={14} fill="currentColor" />
      </span>
      {durationLabel ? (
        <span className="media-library-duration-badge">{durationLabel}</span>
      ) : null}
    </div>
  );
};

type MediaKindFilter = "all" | "image" | "video" | "audio";
type SourceKindValue =
  | "native_imagegen"
  | "mcp_imagegen"
  | "code_interpreter"
  | "chat_upload"
  | "imported";
type SourceKindFilter = "all" | SourceKindValue;
type RatioFilter = "all" | "landscape" | "square" | "portrait";
type TimeFilter = "all" | "today" | "7d" | "30d";
type SortBy = "newest" | "oldest" | "name";

const resolveMediaKind = (
  record: ImageLibraryRecord,
): "image" | "video" | "audio" => {
  const kind = record.mediaKind?.toLowerCase();
  if (kind === "video" || kind === "audio" || kind === "image") {
    return kind;
  }
  const mime = record.mimeType?.toLowerCase() ?? "";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "image";
};

const resolveSourceKind = (record: ImageLibraryRecord): SourceKindValue => {
  switch (record.sourceKind) {
    case "native_imagegen":
    case "mcp_imagegen":
    case "code_interpreter":
    case "chat_upload":
    case "imported":
      return record.sourceKind;
    default:
      if (record.prompt || record.model || record.provider) {
        return "mcp_imagegen";
      }
      return "imported";
  }
};

const sourceLabelKey = (source: SourceKindValue): string => {
  switch (source) {
    case "native_imagegen":
      return "mediaLibrary.source.nativeImageGen";
    case "mcp_imagegen":
      return "mediaLibrary.source.mcpImageGen";
    case "code_interpreter":
      return "mediaLibrary.source.codeInterpreter";
    case "chat_upload":
      return "mediaLibrary.source.chatUpload";
    case "imported":
      return "mediaLibrary.source.imported";
  }
};

const sourceBadgeModifier = (source: SourceKindValue): string => {
  switch (source) {
    case "native_imagegen":
      return "native";
    case "mcp_imagegen":
      return "mcp";
    case "code_interpreter":
      return "code";
    case "chat_upload":
      return "upload";
    case "imported":
      return "imported";
  }
};

const mediaExtLabel = (record: ImageLibraryRecord): string => {
  const ext = record.fileName.split(".").pop()?.trim().toUpperCase();
  if (ext && ext.length <= 5) return ext;
  const sub = record.mimeType
    .split("/")[1]
    ?.split(";")[0]
    ?.trim()
    .toUpperCase();
  return sub || resolveMediaKind(record).toUpperCase();
};

/** data URL → Blob（不走 fetch：CSP connect-src 不允许 data:） */
const dataUrlToBlob = (dataUrl: string): Blob => {
  const [header, base64] = dataUrl.split(",");
  const mimeType =
    /^data:([^;]+)/.exec(header)?.[1] ?? "application/octet-stream";
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
};

/** 图片 data URL 进程内缓存，避免重复 IPC */
const imageDataCache = new Map<string, string>();

/** 卡片「更多操作」菜单宽度（与 ContextMenu 的最小宽度一致，用于按钮右对齐弹出） */
const CARD_MENU_WIDTH = 150;

const saveBlob = async (dataUrl: string, filename: string): Promise<void> => {
  const blob = dataUrlToBlob(dataUrl);
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

const ratioKind = (record: ImageLibraryRecord): RatioFilter => {
  if (!record.width || !record.height) return "all";
  const ratio = record.width / record.height;
  if (ratio > 1.05) return "landscape";
  if (ratio < 0.95) return "portrait";
  return "square";
};

/** 字节数 → 人类可读大小 */
const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
};

/** 从拖拽数据中读取图库图片 id 列表（application/json「library-images」协议）。 */
const readDraggedImageIds = (dataTransfer: DataTransfer): string[] => {
  const jsonData = dataTransfer.getData("application/json");
  if (!jsonData) {
    return [];
  }
  try {
    const parsed = JSON.parse(jsonData) as {
      type?: unknown;
      images?: unknown;
    };
    if (parsed.type !== "library-images" || !Array.isArray(parsed.images)) {
      return [];
    }
    return parsed.images
      .map((image) => (image as { id?: unknown })?.id)
      .filter((id): id is string => typeof id === "string");
  } catch {
    return [];
  }
};

export const ImageLibraryPanel = ({
  onNavigateToConversation,
  onSwitchToChat,
}: ImageLibraryPanelProps): React.JSX.Element => {
  const { t } = useI18n();
  const [items, setItems] = useState<ImageLibraryRecord[]>([]);
  const [albums, setAlbums] = useState<ImageAlbumRecord[]>([]);
  const [videoDurations, setVideoDurations] = useState<Record<string, number>>(
    {},
  );
  const [migratingLegacy, setMigratingLegacy] = useState(false);
  /**
   * 扁平层级视图：默认直接展示「全部」图片网格，
   * 顶部相册栏（全部 / 未分类 / 相册）一键切换浏览范围。
   */
  /** 当前选中的相册：\"all\" = 全部，\"\" = 未分类，其他 = 相册 id */
  const [activeAlbum, setActiveAlbum] = useState<string>("all");
  const [creatingAlbum, setCreatingAlbum] = useState(false);
  const [newAlbumName, setNewAlbumName] = useState("");
  /** 正在重命名的相册（null = 未在重命名） */
  const [renamingAlbum, setRenamingAlbum] = useState<ImageAlbumRecord | null>(
    null,
  );
  const [renameAlbumName, setRenameAlbumName] = useState("");
  /** 新建/重命名相册对话框内联错误提示 */
  const [albumError, setAlbumError] = useState("");
  /** 新建/重命名提交中（防重复提交） */
  const [albumBusy, setAlbumBusy] = useState(false);
  const createAlbumInputRef = useRef<HTMLInputElement | null>(null);
  const renameAlbumInputRef = useRef<HTMLInputElement | null>(null);
  const [pendingAlbumDelete, setPendingAlbumDelete] =
    useState<ImageAlbumRecord | null>(null);
  /** 搜索关键词（匹配文件名 / prompt / 模型 / 服务商） */
  const [searchQuery, setSearchQuery] = useState("");
  /** 排序方式：最新优先 / 最早优先 / 按名称 */
  const [sortBy, setSortBy] = useState<SortBy>("newest");
  /** 已选中的图片 id 集合（批量操作） */
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  /** 批量删除确认弹窗开关 */
  const [pendingBatchDelete, setPendingBatchDelete] = useState(false);
  /** 图片卡片右键菜单 */
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    record: ImageLibraryRecord;
  } | null>(null);
  /** 图片卡片「更多操作」菜单（⋮ 按钮弹出，复用右键菜单组件） */
  const [cardMenu, setCardMenu] = useState<{
    x: number;
    y: number;
    record: ImageLibraryRecord;
  } | null>(null);
  /** ⋮ 按钮按下时菜单已展开（此时由菜单自行关闭，随后的 click 不再重新打开） */
  const cardMenuSuppressOpenRef = useRef(false);
  /** 当前「移入相册」下拉展开中的卡片 id（菜单为 portal，需手动保持卡片悬停态） */
  const [albumMenuCardId, setAlbumMenuCardId] = useState<string | null>(null);
  /** 相册封面 dataUrl 缓存（key = albumId） */
  const [albumCovers, setAlbumCovers] = useState<Record<string, string>>({});
  /** 最近一次复制成功的标识（用于"已复制"反馈） */
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copiedKeyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 轻量操作反馈（设为封面/发送到聊天框等，数秒后消失）。 */
  const [actionToast, setActionToast] = useState<string | null>(null);
  const actionToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  /** 相册排序拖拽中（携带的相册 id）。 */
  const [draggingAlbumId, setDraggingAlbumId] = useState<string | null>(null);
  /** 手动导入图片中 */
  const [importing, setImporting] = useState(false);
  /** 拖拽悬停的目标相册（null = 无；"none" = 未分类） */
  const [dragOverAlbum, setDragOverAlbum] = useState<string | null>(null);
  /** 增量渲染上限（滚动到底加载更多） */
  const [visibleLimit, setVisibleLimit] = useState(60);
  /** 网格滚动容器（用于滚动增量渲染） */
  const contentRef = useRef<HTMLDivElement | null>(null);
  /** 网格容器（用于估算列数） */
  const gridRef = useRef<HTMLDivElement | null>(null);
  /** 卡片 DOM 引用（键盘导航 focus 用） */
  const cardRefs = useRef<Map<string, HTMLDivElement | null>>(new Map());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [mediaFilter, setMediaFilter] = useState<MediaKindFilter>("all");
  const [sourceFilter, setSourceFilter] = useState<SourceKindFilter>("all");
  const [ratioFilter, setRatioFilter] = useState<RatioFilter>("all");
  const [timeFilter, setTimeFilter] = useState<TimeFilter>("all");
  const [modelFilter, setModelFilter] = useState("all");
  const [providerFilter, setProviderFilter] = useState("all");
  const [dataUrls, setDataUrls] = useState<Record<string, string>>({});
  const [lightbox, setLightbox] = useState<ImageLibraryRecord | null>(null);
  const [lightboxMediaUrl, setLightboxMediaUrl] = useState<string | null>(null);
  const [lightboxMediaLoading, setLightboxMediaLoading] = useState(false);
  const [lightboxMediaError, setLightboxMediaError] = useState(false);
  /** 灯箱详情面板是否展开（收起可避免遮挡图片） */
  const [lightboxDetailsOpen, setLightboxDetailsOpen] = useState(true);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [pendingDeletion, setPendingDeletion] =
    useState<ImageLibraryRecord | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [records, albumRecords] = await Promise.all([
        window.snow.listImageLibrary(),
        window.snow.listImageAlbums().catch(() => []),
      ]);
      setItems(records);
      setAlbums(albumRecords);
    } catch (loadError) {
      setError(
        loadError instanceof Error ? loadError.message : String(loadError),
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const handleLibraryChanged = (): void => {
      void load();
    };
    window.addEventListener(IMAGE_LIBRARY_CHANGED_EVENT, handleLibraryChanged);
    return () =>
      window.removeEventListener(
        IMAGE_LIBRARY_CHANGED_EVENT,
        handleLibraryChanged,
      );
  }, [load]);

  // 批量解析图片缩略图 data URL（跳过视频/音频，避免预加载大体积音视频）
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const imageItems = items.filter(
        (record) => resolveMediaKind(record) === "image",
      );
      const next: Record<string, string> = {};
      // 先回填进程内缓存：组件重挂载后 dataUrls 已清空但缓存仍在，
      // 若不回填，pending 为空时 setDataUrls 不会被调用，图片会一直卡在占位符
      for (const record of imageItems) {
        const cached = imageDataCache.get(record.relativePath);
        if (cached) {
          next[record.relativePath] = cached;
        }
      }
      const pending = imageItems.filter(
        (record) => !imageDataCache.has(record.relativePath),
      );
      let cursor = 0;
      const workerCount = Math.min(6, Math.max(1, pending.length));
      const worker = async (): Promise<void> => {
        while (!cancelled) {
          const idx = cursor++;
          if (idx >= pending.length) return;
          const record = pending[idx];
          try {
            const dataUrl = await window.snow.resolveLibraryImage(
              record.relativePath,
            );
            if (dataUrl) {
              imageDataCache.set(record.relativePath, dataUrl);
              next[record.relativePath] = dataUrl;
            }
          } catch {
            // 单张失败不中断
          }
        }
      };
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      if (!cancelled && Object.keys(next).length > 0) {
        setDataUrls((prev) => ({ ...prev, ...next }));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [items]);

  // 批量解析相册封面（复用图片 dataUrl 缓存；封面变化时自动重拉）
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const next: Record<string, string> = {};
      for (const album of albums) {
        if (cancelled || !album.coverPath) continue;
        const cached = imageDataCache.get(album.coverPath);
        if (cached) {
          next[album.id] = cached;
          continue;
        }
        try {
          const dataUrl = await window.snow.resolveLibraryImage(
            album.coverPath,
          );
          if (dataUrl) {
            imageDataCache.set(album.coverPath, dataUrl);
            next[album.id] = dataUrl;
          }
        } catch {
          // 单张失败不中断
        }
      }
      if (!cancelled) {
        setAlbumCovers((prev) => {
          const albumIds = new Set(albums.map((a) => a.id));
          const merged = { ...prev, ...next };
          for (const id of Object.keys(merged)) {
            if (!albumIds.has(id)) delete merged[id];
          }
          return merged;
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [albums]);

  const models = useMemo(
    () => [...new Set(items.map((item) => item.model).filter(Boolean))].sort(),
    [items],
  );
  const providers = useMemo(
    () =>
      [...new Set(items.map((item) => item.provider).filter(Boolean))].sort(),
    [items],
  );

  const mediaCounts = useMemo(() => {
    const counts = { all: items.length, image: 0, video: 0, audio: 0 };
    for (const item of items) {
      counts[resolveMediaKind(item)] += 1;
    }
    return counts;
  }, [items]);

  const availableSources = useMemo(() => {
    const order: SourceKindValue[] = [
      "native_imagegen",
      "mcp_imagegen",
      "code_interpreter",
      "chat_upload",
      "imported",
    ];
    const present = new Set(items.map(resolveSourceKind));
    return order.filter((source) => present.has(source));
  }, [items]);

  const filtered = useMemo(() => {
    const now = Date.now();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const dayMs = 24 * 60 * 60 * 1000;
    const keyword = searchQuery.trim().toLowerCase();
    const matched = items.filter((item) => {
      const mediaKind = resolveMediaKind(item);
      if (mediaFilter !== "all" && mediaKind !== mediaFilter) {
        return false;
      }
      if (sourceFilter !== "all" && resolveSourceKind(item) !== sourceFilter) {
        return false;
      }
      // 搜索：文件名 / prompt / 模型 / 服务商 模糊匹配
      if (keyword) {
        const haystack = [item.fileName, item.prompt, item.model, item.provider]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(keyword)) {
          return false;
        }
      }
      // 相册过滤："all" = 全部；"" = 未分类；其他 = 指定相册
      if (activeAlbum === "none") {
        if (item.albumId !== null) {
          return false;
        }
      } else if (activeAlbum !== "all" && item.albumId !== activeAlbum) {
        return false;
      }
      if (
        (mediaFilter === "all" || mediaFilter === "image") &&
        ratioFilter !== "all" &&
        ratioKind(item) !== ratioFilter
      ) {
        return false;
      }
      if (modelFilter !== "all" && item.model !== modelFilter) {
        return false;
      }
      if (providerFilter !== "all" && item.provider !== providerFilter) {
        return false;
      }
      if (timeFilter !== "all") {
        const created = new Date(item.createdAt.replace(" ", "T")).getTime();
        const limit =
          timeFilter === "today"
            ? todayStart.getTime()
            : timeFilter === "7d"
              ? now - 7 * dayMs
              : now - 30 * dayMs;
        if (!Number.isFinite(created) || created < limit) {
          return false;
        }
      }
      return true;
    });
    if (sortBy === "oldest") {
      return [...matched].sort(
        (a, b) =>
          a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
      );
    }
    if (sortBy === "name") {
      return [...matched].sort((a, b) =>
        a.fileName.localeCompare(b.fileName, undefined, { numeric: true }),
      );
    }
    return matched; // newest：后端已按 created_at DESC 返回
  }, [
    items,
    mediaFilter,
    sourceFilter,
    activeAlbum,
    ratioFilter,
    timeFilter,
    modelFilter,
    providerFilter,
    searchQuery,
    sortBy,
  ]);

  // ------------------------------------------------------------------
  // 相册操作
  // ------------------------------------------------------------------

  /** 打开「新建相册」对话框（重置输入与错误） */
  const openCreateAlbum = (): void => {
    setNewAlbumName("");
    setAlbumError("");
    setCreatingAlbum(true);
  };

  const closeCreateAlbum = (): void => {
    if (albumBusy) return;
    setCreatingAlbum(false);
    setNewAlbumName("");
    setAlbumError("");
  };

  const confirmCreateAlbum = async (): Promise<void> => {
    const name = newAlbumName.trim();
    if (!name) return;
    setAlbumBusy(true);
    try {
      const album = await window.snow.createImageAlbum(name);
      setAlbums((prev) => [album, ...prev]);
      setNewAlbumName("");
      setCreatingAlbum(false);
      setAlbumError("");
      // 创建成功后直接进入该相册的图片视图
      setActiveAlbum(album.id);
    } catch (albumError) {
      console.warn("[image-library] create album failed", albumError);
      setAlbumError(
        albumError instanceof Error ? albumError.message : String(albumError),
      );
    } finally {
      setAlbumBusy(false);
    }
  };

  /** 打开「重命名相册」对话框（预填当前名称） */
  const startRenameAlbum = (album: ImageAlbumRecord): void => {
    setRenamingAlbum(album);
    setRenameAlbumName(album.name);
    setAlbumError("");
  };

  const closeRenameAlbum = (): void => {
    if (albumBusy) return;
    setRenamingAlbum(null);
    setRenameAlbumName("");
    setAlbumError("");
  };

  const confirmRenameAlbum = async (): Promise<void> => {
    const album = renamingAlbum;
    const name = renameAlbumName.trim();
    if (!album || !name) {
      return;
    }
    setAlbumBusy(true);
    try {
      const updated = await window.snow.renameImageAlbum(album.id, name);
      setAlbums((prev) =>
        prev.map((item) => (item.id === album.id ? updated : item)),
      );
      setRenamingAlbum(null);
      setRenameAlbumName("");
      setAlbumError("");
    } catch (renameError) {
      console.warn("[image-library] rename album failed", renameError);
      setAlbumError(
        renameError instanceof Error
          ? renameError.message
          : String(renameError),
      );
    } finally {
      setAlbumBusy(false);
    }
  };

  const confirmDeleteAlbum = async (): Promise<void> => {
    const album = pendingAlbumDelete;
    if (!album) {
      return;
    }
    setPendingAlbumDelete(null);
    try {
      await window.snow.deleteImageAlbum(album.id);
      setAlbums((prev) => prev.filter((item) => item.id !== album.id));
      // 相册内图片置为未分类，同步本地状态
      setItems((prev) =>
        prev.map((item) =>
          item.albumId === album.id ? { ...item, albumId: null } : item,
        ),
      );
      if (activeAlbum === album.id) {
        setActiveAlbum("all");
      }
    } catch (deleteError) {
      console.warn("[image-library] delete album failed", deleteError);
    }
  };

  /** 移动图片到相册（value 为空 = 未分类） */
  const moveToAlbum = async (
    record: ImageLibraryRecord,
    albumId: string,
  ): Promise<void> => {
    const target = albumId || null;
    if (target === record.albumId) {
      return;
    }
    try {
      await window.snow.setImageAlbum(record.id, target);
      setItems((prev) =>
        prev.map((item) =>
          item.id === record.id ? { ...item, albumId: target } : item,
        ),
      );
      // 刷新相册计数与封面（懒刷新：移入/移出后重新拉取相册列表）
      const albumRecords = await window.snow
        .listImageAlbums()
        .catch(() => null);
      if (albumRecords) {
        setAlbums(albumRecords);
      }
    } catch (moveError) {
      console.warn("[image-library] move image failed", moveError);
    }
  };

  // ------------------------------------------------------------------
  // 搜索 / 选择 / 批量操作
  // ------------------------------------------------------------------

  /** 复制文本到剪贴板（带"已复制"反馈） */
  const copyText = async (text: string, key: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // 降级方案：临时 textarea + execCommand
      const textarea = document.createElement("textarea");
      textarea.value = text;
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      textarea.remove();
    }
    setCopiedKey(key);
    if (copiedKeyTimerRef.current) {
      clearTimeout(copiedKeyTimerRef.current);
    }
    copiedKeyTimerRef.current = setTimeout(() => setCopiedKey(null), 1500);
  };

  /** 轻量操作反馈（数秒后自动消失）。 */
  const showActionToast = useCallback((text: string): void => {
    setActionToast(text);
    if (actionToastTimerRef.current) {
      clearTimeout(actionToastTimerRef.current);
    }
    actionToastTimerRef.current = setTimeout(() => setActionToast(null), 2000);
  }, []);

  useEffect(() => {
    return () => {
      if (actionToastTimerRef.current) {
        clearTimeout(actionToastTimerRef.current);
      }
    };
  }, []);

  /** 批量复制选中图片的提示词（按选择顺序拼接，空提示词跳过）。 */
  const handleBatchCopyPrompts = useCallback(async (): Promise<void> => {
    const ids = [...selectedIds];
    if (ids.length === 0) {
      return;
    }
    const texts = ids
      .map((id) => items.find((record) => record.id === id))
      .filter(
        (record): record is ImageLibraryRecord =>
          !!record && record.prompt.trim() !== "",
      )
      .map((record) => record.prompt.trim());
    if (texts.length === 0) {
      return;
    }
    await copyText(texts.join("\n\n"), "batch-prompts");
  }, [selectedIds, items]);

  /** 灯箱/卡片：发送当前媒体到聊天输入框（>20 MB 视频自动抽取带时间戳关键帧；通过队列总线防卸载丢事件，并切回聊天视图）。 */
  const sendToChat = useCallback(
    async (record: ImageLibraryRecord): Promise<void> => {
      const kind = resolveMediaKind(record);
      if (kind === "video" && record.sizeBytes > MAX_INLINE_MEDIA_BYTES) {
        const streamUrl = libraryMediaUrl(record.relativePath);
        if (!streamUrl) {
          return;
        }
        const fileName = record.fileName || "video.mp4";
        try {
          const result = await extractVideoKeyframes({
            src: streamUrl,
            fileName,
          });
          dispatchChatInputImages(
            result.frames.map((frame) => ({
              name: buildKeyframeImageName(fileName, frame.timestampLabel),
              dataUrl: frame.dataUrl,
            })),
            { prefixText: result.caption },
          );
          setLightbox(null);
          showActionToast(
            t("chatInput.media.keyframesExtracted", {
              defaultValue:
                "Converted video into {{count}} timestamped keyframe(s).",
              values: { count: result.frames.length },
            }),
          );
          onSwitchToChat?.();
        } catch {
          showActionToast(
            t("chatInput.media.keyframeFailed", {
              defaultValue: "Unable to sample keyframes from this video.",
            }),
          );
        }
        return;
      }
      if (kind === "video" || kind === "audio") {
        dispatchChatInputMedia([
          {
            kind,
            name:
              record.fileName || (kind === "video" ? "video.mp4" : "audio.mp3"),
            source: record.relativePath,
            mimeType: record.mimeType,
          },
        ]);
        setLightbox(null);
        showActionToast(t("settings.imageLibrarySentToChat"));
        onSwitchToChat?.();
        return;
      }
      const dataUrl =
        dataUrls[record.relativePath] ??
        (await window.snow.resolveLibraryImage(record.relativePath));
      if (!dataUrl) {
        return;
      }
      dispatchChatInputImages([
        {
          name: record.fileName || "image.png",
          dataUrl,
        },
      ]);
      setLightbox(null);
      showActionToast(t("settings.imageLibrarySentToChat"));
      onSwitchToChat?.();
    },
    [dataUrls, onSwitchToChat, showActionToast, t],
  );

  /** 跳转到生成/上传该媒体的来源会话。 */
  const handleJumpToConversation = useCallback(
    async (record: ImageLibraryRecord): Promise<void> => {
      const conversationId = record.conversationId?.trim();
      if (!conversationId || !onNavigateToConversation) {
        return;
      }
      let directoryId = "";
      try {
        const conv = await window.snow.getChatConversation(conversationId);
        directoryId = conv?.directoryId ?? "";
      } catch {
        directoryId = "";
      }
      if (!directoryId) {
        return;
      }
      setLightbox(null);
      await onNavigateToConversation({ conversationId, directoryId });
    },
    [onNavigateToConversation],
  );

  /** 一键将旧消息中内嵌 base64 的原生生图迁移落盘到媒体库。 */
  const handleMigrateLegacy = useCallback(async (): Promise<void> => {
    if (migratingLegacy) return;
    setMigratingLegacy(true);
    try {
      const result = await window.snow.migrateLegacyNativeImages();
      if (result.migratedImages > 0) {
        await load();
        showActionToast(
          t("mediaLibrary.migrateLegacyDone", {
            defaultValue: "Migrated {{count}} legacy image(s) to disk",
            values: { count: result.migratedImages },
          }),
        );
      } else {
        showActionToast(
          t("mediaLibrary.migrateLegacyNone", {
            defaultValue: "No legacy embedded images found",
          }),
        );
      }
    } catch (migrationError) {
      console.warn("[image-library] legacy migration failed", migrationError);
    } finally {
      setMigratingLegacy(false);
    }
  }, [load, migratingLegacy, showActionToast, t]);

  /** 灯箱/卡片：设为绘图工作台参考图（通过队列总线保证首次懒加载不丢事件）。 */
  const setAsReference = useCallback(
    (record: ImageLibraryRecord): void => {
      dispatchDrawingReference({
        path: record.relativePath,
        mimeType: record.mimeType,
      });
      showActionToast(t("settings.imageLibraryRefSet"));
    },
    [showActionToast, t],
  );

  /** 将图片设为所在相册的手动封面。 */
  const handleSetCover = useCallback(
    async (record: ImageLibraryRecord): Promise<void> => {
      if (!record.albumId) {
        return;
      }
      try {
        const updated = await window.snow.setImageAlbumCover(
          record.albumId,
          record.id,
        );
        setAlbums((prev) =>
          prev.map((album) => (album.id === updated.id ? updated : album)),
        );
        showActionToast(t("settings.imageLibraryCoverSet"));
      } catch (coverError) {
        console.warn("[image-library] set album cover failed", coverError);
      }
    },
    [showActionToast, t],
  );

  /** 相册排序拖拽：把 dragging 相册移动到目标相册位置并持久化。 */
  const reorderAlbumTo = useCallback(
    (draggedId: string, targetId: string): void => {
      if (draggedId === targetId) {
        return;
      }
      const ids = albums.map((album) => album.id);
      const from = ids.indexOf(draggedId);
      const to = ids.indexOf(targetId);
      if (from < 0 || to < 0) {
        return;
      }
      ids.splice(from, 1);
      ids.splice(to, 0, draggedId);
      const byId = new Map(albums.map((album) => [album.id, album]));
      setAlbums(
        ids
          .map((id) => byId.get(id))
          .filter((album): album is ImageAlbumRecord => !!album),
      );
      void window.snow.reorderImageAlbums(ids).catch((error) => {
        console.warn("[image-library] reorder albums failed", error);
      });
    },
    [albums],
  );

  /** 单选 / Ctrl 点选切换；Shift 为范围连选（基于当前过滤+排序结果） */
  const toggleSelect = (
    record: ImageLibraryRecord,
    shiftKey: boolean,
  ): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (shiftKey) {
        // 范围选择：从最后选中的一项到当前项（含端点）
        const currentIndex = filtered.findIndex((r) => r.id === record.id);
        if (currentIndex < 0) return prev;
        let anchorIndex = -1;
        for (let i = filtered.length - 1; i >= 0; i--) {
          if (next.has(filtered[i].id)) {
            anchorIndex = i;
            break;
          }
        }
        if (anchorIndex < 0) {
          next.add(record.id);
          return next;
        }
        const [from, to] =
          anchorIndex < currentIndex
            ? [anchorIndex, currentIndex]
            : [currentIndex, anchorIndex];
        for (let i = from; i <= to; i++) {
          next.add(filtered[i].id);
        }
        return next;
      }
      if (next.has(record.id)) {
        next.delete(record.id);
      } else {
        next.add(record.id);
      }
      return next;
    });
  };

  /** 全选 / 取消全选（作用于当前过滤结果） */
  const toggleSelectAll = (): void => {
    setSelectedIds((prev) => {
      if (filtered.length > 0 && prev.size === filtered.length) {
        return new Set();
      }
      return new Set(filtered.map((r) => r.id));
    });
  };

  const clearSelection = (): void => {
    setSelectedIds(new Set());
  };

  /** 批量移入相册（albumId 空 = 移出到未分类；idsOverride 供拖拽批量归类） */
  const batchMoveToAlbum = async (
    albumId: string,
    idsOverride?: string[],
  ): Promise<void> => {
    const target = albumId || null;
    const ids = idsOverride ?? [...selectedIds];
    if (ids.length === 0) {
      return;
    }
    try {
      await Promise.all(ids.map((id) => window.snow.setImageAlbum(id, target)));
      setItems((prev) =>
        prev.map((item) =>
          ids.includes(item.id) ? { ...item, albumId: target } : item,
        ),
      );
      const albumRecords = await window.snow
        .listImageAlbums()
        .catch(() => null);
      if (albumRecords) {
        setAlbums(albumRecords);
      }
      clearSelection();
    } catch (moveError) {
      console.warn("[image-library] batch move failed", moveError);
    }
  };

  /** 批量删除（逐个删除，任一失败不中断其余） */
  const confirmBatchDelete = async (): Promise<void> => {
    const ids = [...selectedIds];
    setPendingBatchDelete(false);
    try {
      for (const id of ids) {
        const record = items.find((r) => r.id === id);
        if (record) {
          imageDataCache.delete(record.relativePath);
        }
        await window.snow.deleteImageLibraryImage(id);
      }
      setItems((prev) => prev.filter((item) => !ids.includes(item.id)));
      if (lightbox && ids.includes(lightbox.id)) {
        setLightbox(null);
      }
      clearSelection();
    } catch (deleteError) {
      console.warn("[image-library] batch delete failed", deleteError);
    }
  };

  /** 打开图片右键菜单 */
  const openContextMenu = (
    event: React.MouseEvent,
    record: ImageLibraryRecord,
  ): void => {
    event.preventDefault();
    setContextMenu({ x: event.clientX, y: event.clientY, record });
  };

  /** 打开卡片「更多操作」菜单（按 ⋮ 按钮右对齐弹出） */
  const openCardMenu = (
    trigger: HTMLButtonElement,
    record: ImageLibraryRecord,
  ): void => {
    const rect = trigger.getBoundingClientRect();
    setCardMenu({
      x: Math.max(8, rect.right - CARD_MENU_WIDTH),
      y: rect.bottom + 4,
      record,
    });
  };

  // ------------------------------------------------------------------
  // 导入 / 拖拽归类 / 键盘导航 / 滚动增量
  // ------------------------------------------------------------------

  /** 手动导入图片：选择文件 → 复制进图库并写索引 → 刷新列表 */
  const handleImport = useCallback(async (): Promise<void> => {
    const selected = await window.snow.selectImageFiles(
      t("settings.imageLibrarySelectImages"),
    );
    if (!selected || selected.length === 0) {
      return;
    }
    setImporting(true);
    try {
      const imported = await window.snow.importImageFiles(selected);
      if (imported.length > 0) {
        await load();
      }
    } catch (importError) {
      console.warn("[image-library] import failed", importError);
      setError(
        importError instanceof Error
          ? importError.message
          : String(importError),
      );
    } finally {
      setImporting(false);
    }
  }, [t, load]);

  usePublishSettingsPageActions(
    "image-library",
    useMemo<SettingsPageAction[]>(
      () => [
        {
          id: "import",
          label: t("settings.imageLibraryImport"),
          icon: importing ? Loader2 : Upload,
          disabled: importing,
          spinning: importing,
          onClick: () => void handleImport(),
        },
        {
          id: "migrate-legacy",
          label: t("mediaLibrary.migrateLegacy", {
            defaultValue: "Migrate Legacy",
          }),
          icon: migratingLegacy ? Loader2 : Database,
          disabled: migratingLegacy,
          spinning: migratingLegacy,
          onClick: () => void handleMigrateLegacy(),
        },
        {
          id: "refresh",
          label: t("settings.imageLibraryRefresh"),
          icon: RefreshCw,
          onClick: () => void load(),
        },
      ],
      [t, importing, handleImport, migratingLegacy, handleMigrateLegacy, load],
    ),
  );

  // ------------------------------------------------------------------
  // 本地图片文件拖入面板 → 导入图库
  // ------------------------------------------------------------------
  const [panelDragOver, setPanelDragOver] = useState(false);

  const handlePanelDragOver = useCallback(
    (event: React.DragEvent<HTMLDivElement>): void => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      setPanelDragOver(true);
    },
    [],
  );

  const handlePanelDragLeave = useCallback(
    (event: React.DragEvent<HTMLDivElement>): void => {
      if (!event.currentTarget.contains(event.relatedTarget as Node)) {
        setPanelDragOver(false);
      }
    },
    [],
  );

  const handlePanelDrop = useCallback(
    async (event: React.DragEvent<HTMLDivElement>): Promise<void> => {
      event.preventDefault();
      setPanelDragOver(false);
      const files: File[] = [];
      for (let i = 0; i < event.dataTransfer.files.length; i++) {
        const file = event.dataTransfer.files.item(i);
        if (file) {
          files.push(file);
        }
      }
      if (files.length === 0) {
        return;
      }
      const entries = await window.snow.resolveDroppedFiles(files);
      const mediaPaths = entries.filter(
        (entry) =>
          !entry.isDirectory &&
          /\.(png|jpe?g|gif|webp|bmp|avif|ico|mp4|m4v|mov|webm|ogv|mkv|avi|mp3|m4a|aac|ogg|oga|opus|wav|flac)$/i.test(
            entry.path,
          ),
      );
      if (mediaPaths.length === 0) {
        return;
      }
      setImporting(true);
      try {
        const imported = await window.snow.importImageFiles(
          mediaPaths.map((entry) => entry.path),
        );
        if (imported.length > 0) {
          await load();
        }
      } catch (importError) {
        console.warn("[image-library] drag import failed", importError);
        setError(
          importError instanceof Error
            ? importError.message
            : String(importError),
        );
      } finally {
        setImporting(false);
      }
    },
    [load],
  );

  /** 估算网格列数（键盘上下导航用） */
  const getColumnCount = (): number => {
    const grid = gridRef.current;
    const card = grid?.querySelector<HTMLElement>(".image-library-card");
    if (!grid || !card) {
      return 1;
    }
    const gap = 12;
    const step = card.offsetWidth + gap;
    return Math.max(1, Math.floor((grid.clientWidth + gap) / step));
  };

  /** 滚动到底部附近时加载下一批（增量渲染） */
  const handleContentScroll = (): void => {
    const el = contentRef.current;
    if (!el) return;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 300) {
      setVisibleLimit((prev) => Math.min(prev + 60, filtered.length));
    }
  };

  /** 过滤/排序条件变化时重置增量渲染上限 */
  useEffect(() => {
    setVisibleLimit(60);
  }, [
    searchQuery,
    mediaFilter,
    sourceFilter,
    activeAlbum,
    ratioFilter,
    timeFilter,
    modelFilter,
    providerFilter,
    sortBy,
  ]);

  /** 卡片键盘导航（方向键移动焦点 / Delete 删除） */
  const handleCardKeyDown = (
    event: React.KeyboardEvent,
    record: ImageLibraryRecord,
  ): void => {
    const index = filtered.findIndex((r) => r.id === record.id);
    if (index < 0) {
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      setLightbox(record);
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      requestDelete(record);
      return;
    }
    const move = (target: number): void => {
      if (target >= 0 && target < filtered.length) {
        cardRefs.current.get(filtered[target].id)?.focus();
      }
    };
    if (event.key === "ArrowRight") {
      event.preventDefault();
      move(index + 1);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      move(index - 1);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      move(index + getColumnCount());
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      move(index - getColumnCount());
    }
  };

  /** 请求删除图片（弹出确认对话框）。 */
  const requestDelete = (record: ImageLibraryRecord): void => {
    setPendingDeletion(record);
  };

  /** 确认删除图片。 */
  const confirmDelete = async (): Promise<void> => {
    const record = pendingDeletion;
    if (!record) {
      return;
    }
    setPendingDeletion(null);
    setDeletingId(record.id);
    try {
      await window.snow.deleteImageLibraryImage(record.id);
      imageDataCache.delete(record.relativePath);
      setItems((prev) => prev.filter((item) => item.id !== record.id));
      // 若该图处于选中集（批量模式），同步清理避免脏计数
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(record.id);
        return next;
      });
      if (lightbox?.id === record.id) {
        setLightbox(null);
      }
    } finally {
      setDeletingId(null);
    }
  };

  const handleDownload = async (record: ImageLibraryRecord): Promise<void> => {
    const kind = resolveMediaKind(record);
    const suggestedName =
      record.fileName ||
      record.relativePath.split("/").pop() ||
      (kind === "video"
        ? "video.mp4"
        : kind === "audio"
          ? "audio.mp3"
          : "image.png");
    if (kind !== "image") {
      await window.snow.saveLibraryMediaFile(
        record.relativePath,
        suggestedName,
      );
      return;
    }
    const dataUrl =
      dataUrls[record.relativePath] ??
      (await window.snow.resolveLibraryImage(record.relativePath));
    if (!dataUrl) {
      return;
    }
    await saveBlob(dataUrl, suggestedName);
  };

  /** 复制图片到系统剪贴板（可直接粘贴到 QQ / 微信分享）。 */
  const handleCopyImage = async (record: ImageLibraryRecord): Promise<void> => {
    try {
      const ok = await copyImageToClipboard({
        libraryPath: record.relativePath,
      });
      if (ok) {
        showActionToast(t("toolCall.imagegen.imageCopied"));
      }
    } catch (error) {
      console.warn("[image-library] copy image failed", error);
    }
  };

  // 灯箱懒加载：图片走 data URL 缓存；视频/音频直接走 plugin-media://library/... HTTP Range 流式播放（支持 >20 MB 大视频拖动进度条）
  useEffect(() => {
    if (!lightbox) {
      setLightboxMediaUrl(null);
      setLightboxMediaLoading(false);
      setLightboxMediaError(false);
      return;
    }
    const kind = resolveMediaKind(lightbox);
    if (kind !== "image") {
      const streamUrl = libraryMediaUrl(lightbox.relativePath);
      setLightboxMediaUrl(streamUrl ?? null);
      setLightboxMediaLoading(false);
      setLightboxMediaError(!streamUrl);
      return;
    }
    const cached = dataUrls[lightbox.relativePath];
    if (cached) {
      setLightboxMediaUrl(cached);
      setLightboxMediaLoading(false);
      setLightboxMediaError(false);
      return;
    }
    let cancelled = false;
    setLightboxMediaUrl(null);
    setLightboxMediaLoading(true);
    setLightboxMediaError(false);

    void (async () => {
      try {
        const dataUrl = await window.snow.resolveLibraryImage(
          lightbox.relativePath,
        );
        if (cancelled) return;
        if (!dataUrl) {
          setLightboxMediaError(true);
          return;
        }
        imageDataCache.set(lightbox.relativePath, dataUrl);
        setDataUrls((prev) => ({
          ...prev,
          [lightbox.relativePath]: dataUrl,
        }));
        setLightboxMediaUrl(dataUrl);
      } catch {
        if (!cancelled) {
          setLightboxMediaError(true);
        }
      } finally {
        if (!cancelled) {
          setLightboxMediaLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [lightbox]);

  const lightboxKind = lightbox ? resolveMediaKind(lightbox) : "image";
  const lightboxDataUrl = lightbox
    ? (lightboxMediaUrl ?? dataUrls[lightbox.relativePath] ?? "")
    : "";
  /** 灯箱图片在过滤结果中的位置（-1 = 不在结果中） */
  const lightboxIndex = lightbox
    ? filtered.findIndex((r) => r.id === lightbox.id)
    : -1;

  /** 灯箱内前后切换（越界不响应） */
  const showLightboxDelta = (delta: number): void => {
    if (!lightbox) return;
    const index = filtered.findIndex((r) => r.id === lightbox.id);
    if (index < 0) return;
    const nextIndex = index + delta;
    if (nextIndex >= 0 && nextIndex < filtered.length) {
      setLightbox(filtered[nextIndex]);
    }
  };

  /** 重置全部搜索/筛选条件（保留排序） */
  const clearFilters = (): void => {
    setSearchQuery("");
    setMediaFilter("all");
    setSourceFilter("all");
    setActiveAlbum("all");
    setRatioFilter("all");
    setTimeFilter("all");
    setModelFilter("all");
    setProviderFilter("all");
  };

  // ------------------------------------------------------------------
  // 视图：相册栏切换浏览范围（全部 / 未分类 / 相册）
  // ------------------------------------------------------------------

  /** 切换到某个浏览范围（\"all\" / \"none\" / 相册 id） */
  const openGallery = (albumId: string): void => {
    setActiveAlbum(albumId);
  };

  /** gallery 视图顶部标题（当前浏览范围名） */
  const galleryTitle = useMemo(() => {
    if (activeAlbum === "all") return t("settings.imageLibraryAlbumAll");
    if (activeAlbum === "none") return t("settings.imageLibraryAlbumNone");
    const album = albums.find((a) => a.id === activeAlbum);
    return album ? album.name : t("settings.imageLibraryAlbumNone");
  }, [activeAlbum, albums, t]);

  /** 浏览范围切换时重置增量渲染上限与滚动位置 */
  useEffect(() => {
    setVisibleLimit(60);
    if (contentRef.current) {
      contentRef.current.scrollTop = 0;
    }
  }, [activeAlbum]);

  useEffect(() => {
    if (!lightbox) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setLightbox(null);
      }
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        // 在当前过滤+排序结果内前后切换
        const index = filtered.findIndex((r) => r.id === lightbox.id);
        if (index < 0) return;
        const delta = event.key === "ArrowLeft" ? -1 : 1;
        const nextIndex = index + delta;
        if (nextIndex >= 0 && nextIndex < filtered.length) {
          setLightbox(filtered[nextIndex]);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightbox, filtered]);

  // Esc 退出选择模式（灯箱未打开时）
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && selectedIds.size > 0 && !lightbox) {
        clearSelection();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedIds.size, lightbox]);

  // 空状态图标与文案跟随当前媒体类型
  const emptyState =
    mediaFilter === "video"
      ? {
          Icon: Film,
          emptyKey: "settings.imageLibraryEmptyVideo",
          filteredKey: "settings.imageLibraryEmptyFilteredVideo",
          importHintKey: "settings.imageLibraryDragImportHintMedia",
        }
      : mediaFilter === "audio"
        ? {
            Icon: Volume2,
            emptyKey: "settings.imageLibraryEmptyAudio",
            filteredKey: "settings.imageLibraryEmptyFilteredAudio",
            importHintKey: "settings.imageLibraryDragImportHintMedia",
          }
        : mediaFilter === "image"
          ? {
              Icon: ImageIcon,
              emptyKey: "settings.imageLibraryEmpty",
              filteredKey: "settings.imageLibraryEmptyFiltered",
              importHintKey: "settings.imageLibraryDragImportHint",
            }
          : {
              Icon: Layers,
              emptyKey: "settings.imageLibraryEmptyAll",
              filteredKey: "settings.imageLibraryEmptyFilteredAll",
              importHintKey: "settings.imageLibraryDragImportHintMedia",
            };
  const EmptyStateIcon = emptyState.Icon;

  return (
    <div
      className={`api-settings-page image-library-page${
        panelDragOver ? " drag-over" : ""
      }`}
      onDragOver={handlePanelDragOver}
      onDragLeave={handlePanelDragLeave}
      onDrop={(event) => void handlePanelDrop(event)}
    >
      {/* 相册栏 */}
      <div className="import-settings-tabs image-library-albums" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeAlbum === "all"}
          className={`import-settings-tab image-library-album-tab${
            activeAlbum === "all" ? " active" : ""
          }`}
          onClick={() => openGallery("all")}
        >
          <ImageIcon size={13} strokeWidth={1.8} aria-hidden="true" />
          {t("settings.imageLibraryAlbumAll")}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeAlbum === "none"}
          className={`import-settings-tab image-library-album-tab${
            activeAlbum === "none" ? " active" : ""
          }${dragOverAlbum === "none" ? " drag-over" : ""}`}
          onClick={() => openGallery("none")}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes("text/plain")) return;
            event.preventDefault();
            setDragOverAlbum("none");
          }}
          onDragLeave={(event) => {
            if (
              !event.currentTarget.contains(event.relatedTarget as Node | null)
            ) {
              setDragOverAlbum((prev) => (prev === "none" ? null : prev));
            }
          }}
          onDrop={(event) => {
            event.preventDefault();
            event.stopPropagation(); // 阻止冒泡到面板根（避免触发文件导入）
            const draggedIds = readDraggedImageIds(event.dataTransfer);
            setDragOverAlbum(null);
            if (draggedIds.length > 0) {
              void batchMoveToAlbum("", draggedIds);
              return;
            }
            const draggedId = event.dataTransfer.getData("text/plain");
            const record = items.find((r) => r.id === draggedId);
            if (record && record.albumId !== null) {
              void moveToAlbum(record, "");
            }
          }}
        >
          <FolderOpen size={13} strokeWidth={1.8} aria-hidden="true" />
          {t("settings.imageLibraryAlbumNone")}
        </button>
        {albums.map((album) => (
          <span key={album.id} className="image-library-album-tab-wrap">
            <button
              type="button"
              role="tab"
              aria-selected={activeAlbum === album.id}
              className={`import-settings-tab image-library-album-tab${
                activeAlbum === album.id ? " active" : ""
              }${dragOverAlbum === album.id ? " drag-over" : ""}${
                draggingAlbumId === album.id ? " dragging" : ""
              }`}
              onClick={() => openGallery(album.id)}
              title={`${album.name} · ${album.imageCount}`}
              draggable
              onDragStart={(event) => {
                // 相册排序拖拽：自定义 MIME（与图片归类协议区分）
                event.dataTransfer.setData(
                  "application/x-snow-album",
                  album.id,
                );
                event.dataTransfer.effectAllowed = "move";
                setDraggingAlbumId(album.id);
              }}
              onDragEnd={() => setDraggingAlbumId(null)}
              onDragOver={(event) => {
                // 相册排序拖拽优先（move 效果）；否则图片归类（copy 效果）
                if (
                  event.dataTransfer.types.includes("application/x-snow-album")
                ) {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  setDragOverAlbum(album.id);
                  return;
                }
                if (!event.dataTransfer.types.includes("text/plain")) return;
                event.preventDefault();
                setDragOverAlbum(album.id);
              }}
              onDragLeave={(event) => {
                if (
                  !event.currentTarget.contains(
                    event.relatedTarget as Node | null,
                  )
                ) {
                  setDragOverAlbum((prev) => (prev === album.id ? null : prev));
                }
              }}
              onDrop={(event) => {
                event.preventDefault();
                event.stopPropagation(); // 阻止冒泡到面板根（避免触发文件导入）
                const albumDragId = event.dataTransfer.getData(
                  "application/x-snow-album",
                );
                setDragOverAlbum(null);
                setDraggingAlbumId(null);
                if (albumDragId) {
                  // 相册排序：移动到目标位置
                  reorderAlbumTo(albumDragId, album.id);
                  return;
                }
                const draggedIds = readDraggedImageIds(event.dataTransfer);
                if (draggedIds.length > 0) {
                  void batchMoveToAlbum(album.id, draggedIds);
                  return;
                }
                const draggedId = event.dataTransfer.getData("text/plain");
                const record = items.find((r) => r.id === draggedId);
                if (record && record.albumId !== album.id) {
                  void moveToAlbum(record, album.id);
                }
              }}
            >
              {albumCovers[album.id] ? (
                <img
                  className="image-library-album-tab-cover"
                  src={albumCovers[album.id]}
                  alt=""
                />
              ) : (
                <FolderOpen size={13} strokeWidth={1.8} aria-hidden="true" />
              )}
              <span className="image-library-album-tab-name">{album.name}</span>
              <span className="image-library-album-tab-count">
                {album.imageCount}
              </span>
            </button>
            <span className="image-library-album-tab-actions">
              <button
                type="button"
                title={t("settings.imageLibraryAlbumRename")}
                aria-label={t("settings.imageLibraryAlbumRename")}
                onClick={() => startRenameAlbum(album)}
              >
                <Pencil size={10} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="danger"
                title={t("settings.imageLibraryAlbumDelete")}
                aria-label={t("settings.imageLibraryAlbumDelete")}
                onClick={() => setPendingAlbumDelete(album)}
              >
                <Trash2 size={10} aria-hidden="true" />
              </button>
            </span>
          </span>
        ))}
        <button
          type="button"
          className="import-settings-tab image-library-album-add"
          onClick={openCreateAlbum}
          title={t("settings.imageLibraryAlbumCreate")}
        >
          <FolderPlus size={13} strokeWidth={1.8} aria-hidden="true" />
          {t("settings.imageLibraryAlbumCreate")}
        </button>
      </div>

      {/* 批量操作工具栏（有选中图片时显示） */}
      {selectedIds.size > 0 ? (
        <div className="image-library-batch-bar" role="toolbar">
          <button
            type="button"
            className="image-library-batch-close"
            onClick={clearSelection}
            title={t("settings.imageLibraryClearSelection")}
            aria-label={t("settings.imageLibraryClearSelection")}
          >
            <X size={12} aria-hidden="true" />
          </button>
          <span className="image-library-batch-count">
            {t("settings.imageLibrarySelectedCount", {
              values: { count: selectedIds.size },
            })}
          </span>
          <button
            type="button"
            className="image-library-batch-select-all"
            onClick={toggleSelectAll}
          >
            {selectedIds.size === filtered.length && filtered.length > 0
              ? t("settings.imageLibraryClearSelection")
              : t("settings.imageLibrarySelectAll")}
          </button>
          <CustomSelect
            value="__move"
            options={[
              {
                value: "__move",
                label: `${t("settings.imageLibraryAlbumMove")}…`,
              },
              { value: "", label: t("settings.imageLibraryAlbumNone") },
              ...albums.map((album) => ({
                value: album.id,
                label: album.name,
              })),
            ]}
            onChange={(value) => {
              if (value !== "__move") {
                void batchMoveToAlbum(value);
              }
            }}
          />
          <button
            type="button"
            className="image-library-batch-copy"
            onClick={() => void handleBatchCopyPrompts()}
            disabled={copiedKey === "batch-prompts"}
          >
            {copiedKey === "batch-prompts" ? (
              <>
                <Check size={12} aria-hidden="true" />
                {t("settings.imageLibraryCopied")}
              </>
            ) : (
              <>
                <Copy size={12} aria-hidden="true" />
                {t("settings.imageLibraryBatchCopyPrompt")}
              </>
            )}
          </button>
          <button
            type="button"
            className="image-library-batch-delete"
            onClick={() => setPendingBatchDelete(true)}
          >
            <Trash2 size={12} aria-hidden="true" />
            {t("settings.imageLibraryBatchDelete")}
          </button>
        </div>
      ) : null}

      {/* 轻量操作反馈（设为封面/发送到聊天框等） */}
      {actionToast ? (
        <div className="image-library-action-toast" role="status">
          {actionToast}
        </div>
      ) : null}

      <div className="image-library-toolbar">
        <div className="image-library-search">
          <Search size={12} aria-hidden="true" />
          <input
            type="text"
            value={searchQuery}
            onChange={(event) => {
              setSearchQuery(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                setSearchQuery("");
              }
            }}
            placeholder={t("settings.imageLibrarySearchPlaceholder")}
            aria-label={t("settings.imageLibrarySearchPlaceholder")}
          />
          {searchQuery ? (
            <button
              type="button"
              onClick={() => setSearchQuery("")}
              title={t("settings.imageLibrarySearchClear")}
              aria-label={t("settings.imageLibrarySearchClear")}
            >
              <X size={10} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <div className="image-library-filter-group">
          {(
            [
              [
                "all",
                t("mediaLibrary.kind.all", { defaultValue: "All" }),
                Layers,
                mediaCounts.all,
              ],
              [
                "image",
                t("mediaLibrary.kind.image", { defaultValue: "Images" }),
                ImageIcon,
                mediaCounts.image,
              ],
              [
                "video",
                t("mediaLibrary.kind.video", { defaultValue: "Videos" }),
                Film,
                mediaCounts.video,
              ],
              [
                "audio",
                t("mediaLibrary.kind.audio", { defaultValue: "Audio" }),
                Volume2,
                mediaCounts.audio,
              ],
            ] as const
          ).map(([value, label, Icon, count]) => (
            <button
              key={value}
              type="button"
              className={`image-library-filter-btn media-library-kind-btn${
                mediaFilter === value ? " active" : ""
              }`}
              onClick={() => setMediaFilter(value)}
            >
              <Icon size={11} aria-hidden="true" />
              <span>{label}</span>
              {value !== "all" && count > 0 ? (
                <span className="media-library-kind-count">{count}</span>
              ) : null}
            </button>
          ))}
        </div>
        {mediaFilter === "all" || mediaFilter === "image" ? (
          <div className="image-library-filter-group">
            {(
              [
                ["all", t("settings.imageLibraryFilterAll")],
                ["landscape", t("settings.imageLibraryFilterLandscape")],
                ["square", t("settings.imageLibraryFilterSquare")],
                ["portrait", t("settings.imageLibraryFilterPortrait")],
              ] as [RatioFilter, string][]
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={`image-library-filter-btn${
                  ratioFilter === value ? " active" : ""
                }`}
                onClick={() => setRatioFilter(value)}
              >
                {label}
              </button>
            ))}
          </div>
        ) : null}
        {availableSources.length > 1 ? (
          <CustomSelect
            value={sourceFilter}
            options={[
              {
                value: "all",
                label: t("mediaLibrary.source.all", {
                  defaultValue: "All sources",
                }),
              },
              ...availableSources.map((source) => ({
                value: source,
                label: t(sourceLabelKey(source)),
              })),
            ]}
            onChange={(value) => setSourceFilter(value as SourceKindFilter)}
          />
        ) : null}
        <div className="image-library-filter-group">
          {(
            [
              ["all", t("settings.imageLibraryTimeAll")],
              ["today", t("settings.imageLibraryTimeToday")],
              ["7d", t("settings.imageLibraryTime7d")],
              ["30d", t("settings.imageLibraryTime30d")],
            ] as [TimeFilter, string][]
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              className={`image-library-filter-btn${
                timeFilter === value ? " active" : ""
              }`}
              onClick={() => setTimeFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>
        {providers.length > 1 ? (
          <CustomSelect
            value={providerFilter}
            options={[
              { value: "all", label: t("settings.imageLibraryProviderAll") },
              ...providers.map((provider) => ({
                value: provider,
                label: provider,
              })),
            ]}
            onChange={setProviderFilter}
          />
        ) : null}
        {models.length > 1 ? (
          <CustomSelect
            value={modelFilter}
            options={[
              { value: "all", label: t("settings.imageLibraryModelAll") },
              ...models.map((model) => ({ value: model, label: model })),
            ]}
            onChange={setModelFilter}
          />
        ) : null}
        <span className="image-library-count">
          {mediaFilter === "image" ||
          (mediaFilter === "all" &&
            mediaCounts.video === 0 &&
            mediaCounts.audio === 0)
            ? t("settings.imageLibraryCount", {
                values: { count: filtered.length },
              })
            : t("mediaLibrary.itemCount", {
                defaultValue: "{{count}} item(s)",
                values: { count: filtered.length },
              })}
        </span>
        <CustomSelect
          value={sortBy}
          options={[
            { value: "newest", label: t("settings.imageLibrarySortNewest") },
            { value: "oldest", label: t("settings.imageLibrarySortOldest") },
            { value: "name", label: t("settings.imageLibrarySortName") },
          ]}
          onChange={(value) => setSortBy(value as SortBy)}
        />
      </div>

      {/* ===== 图片网格（相册栏切换浏览范围：全部 / 未分类 / 相册） ===== */}
      <div className="image-library-gallery-header">
        <span className="image-library-gallery-title">{galleryTitle}</span>
        <span className="image-library-gallery-count">
          {t("settings.imageLibraryCount", {
            values: { count: filtered.length },
          })}
        </span>
      </div>

      <div
        className="image-library-content"
        ref={contentRef}
        onScroll={handleContentScroll}
      >
        {loading ? (
          <div className="image-library-state" role="status">
            <Loader2
              className="tool-call-icon-spinning"
              size={20}
              aria-hidden="true"
            />
            <span>{t("common.loading")}</span>
          </div>
        ) : error ? (
          <div className="image-library-state">
            <span className="tool-call-error">{error}</span>
          </div>
        ) : filtered.length === 0 ? (
          <div className="image-library-state">
            <span className="image-library-state-icon">
              <EmptyStateIcon size={26} aria-hidden="true" />
            </span>
            {items.length === 0 ? (
              <>
                <span>{t(emptyState.emptyKey)}</span>
                <span className="image-library-state-hint">
                  {t(emptyState.importHintKey)}
                </span>
              </>
            ) : (
              <>
                <span>{t(emptyState.filteredKey)}</span>
                <span className="image-library-state-hint">
                  {t("settings.imageLibraryEmptyFilteredHint")}
                </span>
                <button
                  type="button"
                  className="image-library-state-clear"
                  onClick={clearFilters}
                >
                  <X size={11} aria-hidden="true" />
                  {t("settings.imageLibraryClearFilters")}
                </button>
              </>
            )}
          </div>
        ) : (
          <>
            <div className="image-library-grid masonry" ref={gridRef}>
              {filtered.slice(0, visibleLimit).map((record) => {
                const mediaKind = resolveMediaKind(record);
                const sourceKind = resolveSourceKind(record);
                const sourceLabel = t(sourceLabelKey(sourceKind));
                const src =
                  mediaKind === "image" ? dataUrls[record.relativePath] : "";
                const selected = selectedIds.has(record.id);
                return (
                  <div
                    key={record.id}
                    className={`image-library-card${
                      selected ? " selected" : ""
                    }${
                      albumMenuCardId === record.id ||
                      cardMenu?.record.id === record.id
                        ? " menu-open"
                        : ""
                    }`}
                    role="button"
                    tabIndex={0}
                    ref={(element) => {
                      cardRefs.current.set(record.id, element);
                    }}
                    onClick={() => setLightbox(record)}
                    onKeyDown={(event) => handleCardKeyDown(event, record)}
                    onContextMenu={(event) => openContextMenu(event, record)}
                    draggable
                    onDragStart={(event) => {
                      // 拖拽协议：卡片在选中集中时拖拽整组（批量归类/批量发图），
                      // 否则拖拽单张。application/json 供聊天框/工作台消费，
                      // text/plain 兼容相册 chip 旧协议。
                      const dragged = selectedIds.has(record.id)
                        ? [...selectedIds]
                        : [record.id];
                      const images = dragged
                        .map((id) => items.find((r) => r.id === id))
                        .filter((r): r is ImageLibraryRecord => !!r);
                      event.dataTransfer.setData(
                        "application/json",
                        JSON.stringify({
                          type: "library-images",
                          images: images.map((r) => ({
                            id: r.id,
                            path: r.relativePath,
                            mimeType: r.mimeType,
                            name: r.relativePath.split("/").pop() ?? r.fileName,
                          })),
                        }),
                      );
                      if (images.length === 1) {
                        event.dataTransfer.setData("text/plain", images[0].id);
                      }
                      event.dataTransfer.effectAllowed = "copy";
                    }}
                    title={record.prompt || record.fileName}
                  >
                    <span
                      className={`image-library-card-check${
                        selected ? " checked" : ""
                      }`}
                      role="checkbox"
                      aria-checked={selected}
                      tabIndex={-1}
                      onClick={(event) => {
                        event.stopPropagation();
                        toggleSelect(record, event.shiftKey);
                      }}
                    >
                      {selected ? <Check size={10} aria-hidden="true" /> : null}
                    </span>
                    {mediaKind === "image" ? (
                      src ? (
                        <img src={src} alt={record.prompt || record.fileName} />
                      ) : (
                        <div className="image-library-card-placeholder">
                          <Loader2
                            className="tool-call-icon-spinning"
                            size={16}
                            aria-hidden="true"
                          />
                        </div>
                      )
                    ) : mediaKind === "video" ? (
                      (() => {
                        const streamUrl = libraryMediaUrl(record.relativePath);
                        const durationSec =
                          record.durationMs != null && record.durationMs > 0
                            ? record.durationMs / 1000
                            : videoDurations[record.id];
                        const durationLabel = durationSec
                          ? formatMediaDuration(durationSec)
                          : "";
                        return streamUrl ? (
                          <LazyVideoThumb
                            streamUrl={streamUrl}
                            durationLabel={durationLabel}
                            onDuration={(dur) => {
                              if (!record.durationMs) {
                                setVideoDurations((prev) =>
                                  prev[record.id] === dur
                                    ? prev
                                    : { ...prev, [record.id]: dur },
                                );
                              }
                            }}
                          />
                        ) : (
                          <div
                            className="media-library-av-tile"
                            data-media-kind={mediaKind}
                          >
                            <span className="media-library-av-orb">
                              <Film size={22} aria-hidden="true" />
                            </span>
                            <span className="media-library-av-ext">
                              {mediaExtLabel(record)}
                            </span>
                            <span
                              className="media-library-av-name"
                              title={record.fileName}
                            >
                              {record.fileName}
                            </span>
                            <span className="media-library-av-size">
                              {formatBytes(record.sizeBytes)}
                            </span>
                          </div>
                        );
                      })()
                    ) : (
                      <div
                        className="media-library-av-tile"
                        data-media-kind={mediaKind}
                      >
                        <span className="media-library-av-orb">
                          <Volume2 size={22} aria-hidden="true" />
                        </span>
                        <span className="media-library-av-ext">
                          {mediaExtLabel(record)}
                        </span>
                        <span
                          className="media-library-av-name"
                          title={record.fileName}
                        >
                          {record.fileName}
                        </span>
                        <span className="media-library-av-size">
                          {formatBytes(record.sizeBytes)}
                        </span>
                      </div>
                    )}
                    <div className="image-library-card-meta">
                      <span
                        className={`media-library-source-badge media-library-source-badge--${sourceBadgeModifier(sourceKind)}`}
                      >
                        {sourceLabel}
                      </span>
                      <span className="image-library-card-model">
                        {record.model || record.provider || "—"}
                      </span>
                      <span className="image-library-card-date">
                        {record.createdAt}
                      </span>
                    </div>
                    <div
                      className="image-library-card-actions"
                      onClick={(event) => event.stopPropagation()}
                    >
                      <CustomSelect
                        value={record.albumId ?? ""}
                        options={[
                          {
                            value: "",
                            label: t("settings.imageLibraryAlbumNone"),
                          },
                          ...albums.map((album) => ({
                            value: album.id,
                            label: album.name,
                          })),
                        ]}
                        onChange={(value) => void moveToAlbum(record, value)}
                        onOpenChange={(open) =>
                          setAlbumMenuCardId((prev) =>
                            open ? record.id : prev === record.id ? null : prev,
                          )
                        }
                        portal
                      />
                      <button
                        type="button"
                        className="image-library-card-btn"
                        onPointerDown={() => {
                          // 菜单已展开时，pointerdown 会先让菜单按「点击外部」关闭，
                          // 记下这次按下，避免随后的 click 又把它打开。
                          cardMenuSuppressOpenRef.current =
                            cardMenu?.record.id === record.id;
                        }}
                        onClick={(event) => {
                          if (cardMenuSuppressOpenRef.current) {
                            cardMenuSuppressOpenRef.current = false;
                            return;
                          }
                          openCardMenu(event.currentTarget, record);
                        }}
                        disabled={deletingId === record.id}
                        aria-haspopup="menu"
                        aria-expanded={cardMenu?.record.id === record.id}
                        title={t("settings.imageLibraryMoreActions")}
                        aria-label={t("settings.imageLibraryMoreActions")}
                      >
                        {deletingId === record.id ? (
                          <Loader2
                            className="tool-call-icon-spinning"
                            size={12}
                            aria-hidden="true"
                          />
                        ) : (
                          <MoreVertical size={12} aria-hidden="true" />
                        )}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="image-library-load-more" role="status">
              {visibleLimit < filtered.length ? (
                <>
                  <Loader2
                    className="tool-call-icon-spinning"
                    size={12}
                    aria-hidden="true"
                  />
                  {t("settings.imageLibraryLoadedCount", {
                    values: { loaded: visibleLimit, total: filtered.length },
                  })}
                </>
              ) : (
                <span>{t("settings.imageLibraryAllLoaded")}</span>
              )}
            </div>
          </>
        )}
      </div>

      {lightbox
        ? createPortal(
            <div
              className="tool-call-imagegen-lightbox"
              onClick={() => setLightbox(null)}
              role="presentation"
            >
              <button
                type="button"
                className="image-library-lightbox-nav prev"
                onClick={(event) => {
                  event.stopPropagation();
                  showLightboxDelta(-1);
                }}
                aria-label={t("settings.imageLibraryPrev")}
                title={t("settings.imageLibraryPrev")}
                disabled={lightboxIndex <= 0}
              >
                <ChevronLeft size={22} aria-hidden="true" />
              </button>
              {lightboxMediaLoading ? (
                <div
                  className="tool-call-imagegen-lightbox-loading"
                  onClick={(event) => event.stopPropagation()}
                  role="status"
                >
                  <Loader2
                    className="tool-call-icon-spinning"
                    size={26}
                    aria-hidden="true"
                  />
                  <span>
                    {t("mediaLibrary.loadingMedia", {
                      defaultValue: "Loading media...",
                    })}
                  </span>
                </div>
              ) : lightboxMediaError || !lightboxDataUrl ? (
                <div
                  className="tool-call-imagegen-lightbox-loading"
                  onClick={(event) => event.stopPropagation()}
                  role="status"
                >
                  <span>
                    {t("mediaLibrary.loadMediaFailed", {
                      defaultValue: "Unable to load media file",
                    })}
                  </span>
                </div>
              ) : lightboxKind === "video" ? (
                <video
                  key={lightbox.id}
                  className="media-library-lightbox-video"
                  controls
                  playsInline
                  src={lightboxDataUrl}
                  onClick={(event) => event.stopPropagation()}
                />
              ) : lightboxKind === "audio" ? (
                <div
                  className="media-library-lightbox-audio-card"
                  onClick={(event) => event.stopPropagation()}
                >
                  <span className="media-library-av-orb">
                    <Volume2 size={28} aria-hidden="true" />
                  </span>
                  <span className="media-library-lightbox-audio-title">
                    {lightbox.fileName}
                  </span>
                  <audio controls src={lightboxDataUrl} />
                </div>
              ) : (
                <img
                  key={lightbox.id}
                  src={lightboxDataUrl}
                  alt={lightbox.prompt || lightbox.fileName}
                  onClick={(event) => event.stopPropagation()}
                />
              )}
              <button
                type="button"
                className="image-library-lightbox-nav next"
                onClick={(event) => {
                  event.stopPropagation();
                  showLightboxDelta(1);
                }}
                aria-label={t("settings.imageLibraryNext")}
                title={t("settings.imageLibraryNext")}
                disabled={
                  lightboxIndex < 0 || lightboxIndex >= filtered.length - 1
                }
              >
                <ChevronRight size={22} aria-hidden="true" />
              </button>
              <div
                className="tool-call-imagegen-lightbox-toolbar"
                onClick={(event) => event.stopPropagation()}
              >
                <span className="image-library-lightbox-meta">
                  {lightboxIndex >= 0
                    ? `${lightboxIndex + 1} / ${filtered.length} · `
                    : ""}
                  {t(sourceLabelKey(resolveSourceKind(lightbox)))}
                  {" · "}
                  {lightbox.model ? `${lightbox.model} · ` : ""}
                  {lightbox.provider ? `${lightbox.provider} · ` : ""}
                  {lightbox.createdAt}
                </span>
                {lightboxKind === "image" ? (
                  <button
                    type="button"
                    className="tool-call-imagegen-download"
                    onClick={() => void handleCopyImage(lightbox)}
                    title={t("toolCall.imagegen.copyImageHint")}
                  >
                    <Copy size={13} aria-hidden="true" />
                    {t("toolCall.imagegen.copyImage")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="tool-call-imagegen-download"
                  onClick={() => void handleDownload(lightbox)}
                >
                  <Download size={13} aria-hidden="true" />
                  {t("toolCall.imagegen.download")}
                </button>
                {lightboxKind === "image" ? (
                  <button
                    type="button"
                    className="image-library-lightbox-action"
                    title={t("settings.imageLibrarySetAsReference")}
                    onClick={() => setAsReference(lightbox)}
                  >
                    <Sparkles size={13} aria-hidden="true" />
                    {t("settings.imageLibrarySetAsReference")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="image-library-lightbox-action"
                  title={t("settings.imageLibrarySendToChat")}
                  onClick={() => void sendToChat(lightbox)}
                >
                  <Send size={13} aria-hidden="true" />
                  {t("settings.imageLibrarySendToChat")}
                </button>
                {lightbox.conversationId && onNavigateToConversation ? (
                  <button
                    type="button"
                    className="image-library-lightbox-action"
                    title={t("mediaLibrary.jumpToConversation", {
                      defaultValue: "Open conversation",
                    })}
                    onClick={() => void handleJumpToConversation(lightbox)}
                  >
                    <ArrowUpRight size={13} aria-hidden="true" />
                    {t("mediaLibrary.jumpToConversation", {
                      defaultValue: "Open conversation",
                    })}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="tool-call-imagegen-lightbox-close"
                  onClick={() => setLightbox(null)}
                  aria-label={t("toolCall.imagegen.close")}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
              <div
                className={`image-library-lightbox-details${
                  lightboxDetailsOpen ? "" : " collapsed"
                }`}
                onClick={(event) => event.stopPropagation()}
              >
                <div className="image-library-lightbox-details-head">
                  <span className="image-library-lightbox-details-title">
                    {t("settings.imageLibraryDetails", {
                      defaultValue: "Details",
                    })}
                  </span>
                  <button
                    type="button"
                    className="image-library-lightbox-details-toggle"
                    onClick={() => setLightboxDetailsOpen((open) => !open)}
                    aria-expanded={lightboxDetailsOpen}
                    title={
                      lightboxDetailsOpen
                        ? t("settings.imageLibraryDetailsCollapse", {
                            defaultValue: "Collapse details",
                          })
                        : t("settings.imageLibraryDetailsExpand", {
                            defaultValue: "Expand details",
                          })
                    }
                    aria-label={
                      lightboxDetailsOpen
                        ? t("settings.imageLibraryDetailsCollapse", {
                            defaultValue: "Collapse details",
                          })
                        : t("settings.imageLibraryDetailsExpand", {
                            defaultValue: "Expand details",
                          })
                    }
                  >
                    {lightboxDetailsOpen ? (
                      <ChevronDown size={12} aria-hidden="true" />
                    ) : (
                      <ChevronUp size={12} aria-hidden="true" />
                    )}
                  </button>
                </div>
                {lightboxDetailsOpen ? (
                  <>
                    {lightbox.prompt ? (
                      <div className="image-library-lightbox-prompt">
                        <div className="image-library-lightbox-detail-row">
                          <span className="image-library-lightbox-detail-label">
                            {t("settings.imageLibraryPrompt")}
                          </span>
                          <button
                            type="button"
                            className="image-library-lightbox-copy"
                            onClick={() =>
                              void copyText(lightbox.prompt, "prompt")
                            }
                          >
                            {copiedKey === "prompt" ? (
                              <>
                                <Check size={11} aria-hidden="true" />
                                {t("settings.imageLibraryCopied")}
                              </>
                            ) : (
                              <>
                                <Copy size={11} aria-hidden="true" />
                                {t("settings.imageLibraryCopyPrompt")}
                              </>
                            )}
                          </button>
                        </div>
                        <p className="image-library-lightbox-prompt-text">
                          {lightbox.prompt}
                        </p>
                      </div>
                    ) : null}
                    <div className="image-library-lightbox-detail-grid">
                      <span className="image-library-lightbox-detail-label">
                        {t("settings.imageLibrarySize")}
                      </span>
                      <span>
                        {lightbox.width && lightbox.height
                          ? `${lightbox.width} × ${lightbox.height}`
                          : "—"}
                      </span>
                      <span className="image-library-lightbox-detail-label">
                        {t("settings.imageLibraryFileSize")}
                      </span>
                      <span>{formatBytes(lightbox.sizeBytes)}</span>
                      <span className="image-library-lightbox-detail-label">
                        {t("settings.imageLibraryFileName")}
                      </span>
                      <span className="image-library-lightbox-file-name">
                        {lightbox.fileName}
                      </span>
                      <span className="image-library-lightbox-detail-label">
                        {t("settings.imageLibraryAlbumLabel")}
                      </span>
                      <span>
                        {albums.find((a) => a.id === lightbox.albumId)?.name ??
                          t("settings.imageLibraryAlbumNone")}
                      </span>
                    </div>
                    <div className="image-library-lightbox-nav-hint">
                      ←/→ {t("settings.imageLibraryNavHint")}
                    </div>
                  </>
                ) : null}
              </div>
            </div>,
            document.body,
          )
        : null}

      {contextMenu ? (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          onClose={() => setContextMenu(null)}
          items={[
            ...(resolveMediaKind(contextMenu.record) === "image"
              ? [
                  {
                    id: "copy-image",
                    label: t("toolCall.imagegen.copyImage"),
                    icon: <Copy size={12} aria-hidden="true" />,
                    onClick: () => {
                      setContextMenu(null);
                      void handleCopyImage(contextMenu.record);
                    },
                  },
                ]
              : []),
            {
              id: "download",
              label: t("toolCall.imagegen.download"),
              icon: <Download size={12} aria-hidden="true" />,
              onClick: () => {
                setContextMenu(null);
                void handleDownload(contextMenu.record);
              },
            },
            ...(contextMenu.record.prompt
              ? [
                  {
                    id: "copy-prompt",
                    label: t("settings.imageLibraryCopyPrompt"),
                    icon: <Copy size={12} aria-hidden="true" />,
                    onClick: () => {
                      setContextMenu(null);
                      void copyText(
                        contextMenu.record.prompt,
                        "context-prompt",
                      );
                    },
                  },
                ]
              : []),
            {
              id: "copy-name",
              label: t("settings.imageLibraryCopyFileName"),
              icon: <FileText size={12} aria-hidden="true" />,
              onClick: () => {
                setContextMenu(null);
                void copyText(contextMenu.record.fileName, "context-name");
              },
            },
            {
              id: "send-chat",
              label: t("settings.imageLibrarySendToChat"),
              icon: <Send size={12} aria-hidden="true" />,
              onClick: () => {
                setContextMenu(null);
                void sendToChat(contextMenu.record);
              },
            },
            ...(contextMenu.record.conversationId && onNavigateToConversation
              ? [
                  {
                    id: "jump-conversation",
                    label: t("mediaLibrary.jumpToConversation", {
                      defaultValue: "Open conversation",
                    }),
                    icon: <ArrowUpRight size={12} aria-hidden="true" />,
                    onClick: () => {
                      const rec = contextMenu.record;
                      setContextMenu(null);
                      void handleJumpToConversation(rec);
                    },
                  },
                ]
              : []),
            ...(resolveMediaKind(contextMenu.record) === "image" &&
            contextMenu.record.albumId
              ? [
                  {
                    id: "set-cover",
                    label: t("settings.imageLibrarySetAsCover"),
                    icon: <ImageIcon size={12} aria-hidden="true" />,
                    onClick: () => {
                      setContextMenu(null);
                      void handleSetCover(contextMenu.record);
                    },
                  },
                ]
              : []),
            {
              id: "delete",
              label: t("settings.imageLibraryDelete"),
              icon: <Trash2 size={12} aria-hidden="true" />,
              danger: true,
              separator: true,
              onClick: () => {
                setContextMenu(null);
                requestDelete(contextMenu.record);
              },
            },
          ]}
        />
      ) : null}

      {cardMenu ? (
        <ContextMenu
          x={cardMenu.x}
          y={cardMenu.y}
          onClose={() => setCardMenu(null)}
          items={[
            ...(resolveMediaKind(cardMenu.record) === "image"
              ? [
                  {
                    id: "copy-image",
                    label: t("toolCall.imagegen.copyImage"),
                    icon: <Copy size={12} aria-hidden="true" />,
                    onClick: () => {
                      setCardMenu(null);
                      void handleCopyImage(cardMenu.record);
                    },
                  },
                ]
              : []),
            {
              id: "send-chat",
              label: t("settings.imageLibrarySendToChat"),
              icon: <Send size={12} aria-hidden="true" />,
              onClick: () => {
                const rec = cardMenu.record;
                setCardMenu(null);
                void sendToChat(rec);
              },
            },
            ...(cardMenu.record.conversationId && onNavigateToConversation
              ? [
                  {
                    id: "jump-conversation",
                    label: t("mediaLibrary.jumpToConversation", {
                      defaultValue: "Open conversation",
                    }),
                    icon: <ArrowUpRight size={12} aria-hidden="true" />,
                    onClick: () => {
                      const rec = cardMenu.record;
                      setCardMenu(null);
                      void handleJumpToConversation(rec);
                    },
                  },
                ]
              : []),
            {
              id: "download",
              label: t("toolCall.imagegen.download"),
              icon: <Download size={12} aria-hidden="true" />,
              onClick: () => {
                setCardMenu(null);
                void handleDownload(cardMenu.record);
              },
            },
            {
              id: "delete",
              label: t("settings.imageLibraryDelete"),
              icon: <Trash2 size={12} aria-hidden="true" />,
              danger: true,
              separator: true,
              disabled: deletingId === cardMenu.record.id,
              onClick: () => {
                setCardMenu(null);
                requestDelete(cardMenu.record);
              },
            },
          ]}
        />
      ) : null}

      <ConfirmDialog
        open={pendingDeletion !== null}
        title={t("settings.imageLibraryDeleteTitle", {
          defaultValue: "Delete image",
        })}
        message={t("settings.imageLibraryDeleteConfirm", {
          defaultValue:
            "Delete this image? It will also be removed from the conversation.",
        })}
        confirmLabel={t("settings.imageLibraryDelete", {
          defaultValue: "Delete",
        })}
        cancelLabel={t("settings.cancel", { defaultValue: "Cancel" })}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setPendingDeletion(null)}
        variant="danger"
      />

      <ConfirmDialog
        open={pendingAlbumDelete !== null}
        title={t("settings.imageLibraryAlbumDeleteTitle", {
          defaultValue: "Delete album",
        })}
        message={t("settings.imageLibraryAlbumDeleteConfirm", {
          defaultValue:
            'Delete album "{{name}}"? Its {{count}} image(s) will be kept (moved to Uncategorized).',
          values: {
            name: pendingAlbumDelete?.name ?? "",
            count: pendingAlbumDelete?.imageCount ?? 0,
          },
        })}
        confirmLabel={t("settings.imageLibraryAlbumDelete", {
          defaultValue: "Delete",
        })}
        cancelLabel={t("settings.cancel", { defaultValue: "Cancel" })}
        onConfirm={() => void confirmDeleteAlbum()}
        onCancel={() => setPendingAlbumDelete(null)}
        variant="danger"
      />

      {/* 批量删除确认 */}
      <ConfirmDialog
        open={pendingBatchDelete}
        title={t("settings.imageLibraryBatchDeleteTitle", {
          defaultValue: "Delete selected images",
        })}
        message={t("settings.imageLibraryBatchDeleteConfirm", {
          defaultValue:
            "Delete the {{count}} selected image(s)? They will also be removed from conversations.",
          values: { count: selectedIds.size },
        })}
        confirmLabel={t("settings.imageLibraryBatchDelete", {
          defaultValue: "Delete",
        })}
        cancelLabel={t("settings.cancel", { defaultValue: "Cancel" })}
        onConfirm={() => void confirmBatchDelete()}
        onCancel={() => setPendingBatchDelete(false)}
        variant="danger"
      />

      {/* 新建相册对话框 */}
      <FormDialog
        open={creatingAlbum}
        title={t("settings.imageLibraryAlbumCreate", {
          defaultValue: "New album",
        })}
        confirmLabel={t("common.confirm", { defaultValue: "Confirm" })}
        cancelLabel={t("common.cancel", { defaultValue: "Cancel" })}
        closeLabel={t("common.close", { defaultValue: "Close" })}
        confirmDisabled={!newAlbumName.trim()}
        isSubmitting={albumBusy}
        initialFocusRef={createAlbumInputRef}
        onConfirm={() => void confirmCreateAlbum()}
        onCancel={closeCreateAlbum}
      >
        <label className="form-dialog-field">
          <span className="form-dialog-label">
            {t("settings.imageLibraryAlbumNameLabel", {
              defaultValue: "Album name",
            })}
          </span>
          <input
            ref={createAlbumInputRef}
            className="form-dialog-input"
            disabled={albumBusy}
            maxLength={120}
            onChange={(event) => setNewAlbumName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void confirmCreateAlbum();
              }
            }}
            placeholder={t("settings.imageLibraryAlbumNewPlaceholder", {
              defaultValue: "Album name, Enter to confirm",
            })}
            value={newAlbumName}
          />
        </label>
        {albumError ? (
          <span className="form-dialog-error">{albumError}</span>
        ) : null}
      </FormDialog>

      {/* 重命名相册对话框 */}
      <FormDialog
        open={renamingAlbum !== null}
        title={t("settings.imageLibraryAlbumRename", {
          defaultValue: "Rename album",
        })}
        confirmLabel={t("common.confirm", { defaultValue: "Confirm" })}
        cancelLabel={t("common.cancel", { defaultValue: "Cancel" })}
        closeLabel={t("common.close", { defaultValue: "Close" })}
        confirmDisabled={!renameAlbumName.trim()}
        isSubmitting={albumBusy}
        initialFocusRef={renameAlbumInputRef}
        onConfirm={() => void confirmRenameAlbum()}
        onCancel={closeRenameAlbum}
      >
        <label className="form-dialog-field">
          <span className="form-dialog-label">
            {t("settings.imageLibraryAlbumNameLabel", {
              defaultValue: "Album name",
            })}
          </span>
          <input
            ref={renameAlbumInputRef}
            className="form-dialog-input"
            disabled={albumBusy}
            maxLength={120}
            onChange={(event) => setRenameAlbumName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void confirmRenameAlbum();
              }
            }}
            value={renameAlbumName}
          />
        </label>
        {albumError ? (
          <span className="form-dialog-error">{albumError}</span>
        ) : null}
      </FormDialog>
    </div>
  );
};
