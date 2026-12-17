/**
 * useImageGenActions —— 生图结果卡片与并行图集共享的操作通道。
 *
 * 单图卡片（ImageGenToolCall）和合并图集（ImageGenGallery）此前各写一份
 * 「复制参数 / 复制图片 / 全部保存 / 灯箱复制」，行为容易漂移（例如图集
 * 一度完全没有这些入口）。这里把副作用与反馈状态收成一处，视图只负责摆按钮。
 *
 * 复制图片按 `key` 记录进行中/已复制：单图用固定的 "first" / "lightbox"，
 * 图集用格子 key，互不串台。
 *
 * 说明：保存走主进程 `saveImageSources`（读盘 + 原生目录选择框），
 * 不依赖渲染进程的用户手势与跨源读取，data URL / http(s) / img-proxy:// 都成立。
 */
import { useCallback, useState } from "react";
import { copyImageToClipboard } from "../../../../utils/imageClipboard";

/** 可复制/可保存的一张图。`libraryPath` 仅图库内图片才有，用于优先读原图。 */
export type ImageGenActionSource = { src: string; libraryPath?: string };

type UseImageGenActionsOptions = {
  /** 复制参数写进剪贴板的文本（单图=arguments，图集=调用参数数组） */
  argsText: string;
  /** 结果图片；首张用于「复制图片」，全部用于「全部保存」 */
  sources: ImageGenActionSource[];
};

export type ImageGenActions = {
  copiedArgs: boolean;
  handleCopyArgs: () => Promise<void>;
  /** 工具栏「复制图片」= 首张 */
  copyingImage: boolean;
  copiedImage: boolean;
  handleCopyImage: () => Promise<void>;
  downloadingAll: boolean;
  handleDownloadAll: () => Promise<void>;
  /** 灯箱「复制图片」 */
  copyingLightbox: boolean;
  copiedLightbox: boolean;
  handleCopyLightbox: (src: string) => Promise<void>;
  /** 逐格复制（图集悬浮操作）：key 用于区分反馈状态 */
  copyingKey: string | null;
  copiedKey: string | null;
  handleCopySource: (
    key: string,
    source: ImageGenActionSource,
  ) => Promise<void>;
};

const FIRST_KEY = "__first";
const LIGHTBOX_KEY = "__lightbox";

export const useImageGenActions = ({
  argsText,
  sources,
}: UseImageGenActionsOptions): ImageGenActions => {
  const [copiedArgs, setCopiedArgs] = useState(false);
  const [downloadingAll, setDownloadingAll] = useState(false);
  const [copyingKey, setCopyingKey] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const handleCopyArgs = useCallback(async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(argsText);
      setCopiedArgs(true);
      window.setTimeout(() => setCopiedArgs(false), 1500);
    } catch (error) {
      console.warn("[imagegen] copy args failed", error);
    }
  }, [argsText]);

  const handleCopySource = useCallback(
    async (key: string, source: ImageGenActionSource): Promise<void> => {
      if (!source.src || copyingKey !== null) {
        return;
      }
      setCopyingKey(key);
      try {
        const ok = await copyImageToClipboard({
          src: source.src,
          libraryPath: source.libraryPath,
        });
        if (!ok) {
          return;
        }
        setCopiedKey(key);
        window.setTimeout(
          () => setCopiedKey((current) => (current === key ? null : current)),
          1500,
        );
      } catch (error) {
        console.warn("[imagegen] copy image failed", error);
      } finally {
        setCopyingKey(null);
      }
    },
    [copyingKey],
  );

  /** 复制首张图片到系统剪贴板（可直接粘贴到 QQ / 微信分享）。 */
  const handleCopyImage = useCallback(async (): Promise<void> => {
    const first = sources[0];
    if (!first) {
      return;
    }
    await handleCopySource(FIRST_KEY, first);
  }, [sources, handleCopySource]);

  const handleCopyLightbox = useCallback(
    async (src: string): Promise<void> => {
      await handleCopySource(LIGHTBOX_KEY, { src });
    },
    [handleCopySource],
  );

  const handleDownloadAll = useCallback(async (): Promise<void> => {
    if (downloadingAll || sources.length === 0) {
      return;
    }
    setDownloadingAll(true);
    try {
      await window.snow.saveImageSources(
        sources.map((item) => item.src).filter(Boolean),
      );
    } catch (error) {
      console.warn("[imagegen] downloadAll failed", error);
    } finally {
      setDownloadingAll(false);
    }
  }, [sources, downloadingAll]);

  return {
    copiedArgs,
    handleCopyArgs,
    copyingImage: copyingKey === FIRST_KEY,
    copiedImage: copiedKey === FIRST_KEY,
    handleCopyImage,
    downloadingAll,
    handleDownloadAll,
    copyingLightbox: copyingKey === LIGHTBOX_KEY,
    copiedLightbox: copiedKey === LIGHTBOX_KEY,
    handleCopyLightbox,
    copyingKey,
    copiedKey,
    handleCopySource,
  };
};
