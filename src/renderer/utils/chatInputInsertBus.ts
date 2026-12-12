export const CHAT_INPUT_INSERT_IMAGES_EVENT = "chat-input:insert-images";
export const CHAT_INPUT_INSERT_MEDIA_EVENT = "chat-input:insert-media";

export type ChatInputImageInsertItem = {
  name: string;
  dataUrl: string;
};

export type ChatInputImageInsertBatch = {
  images: ChatInputImageInsertItem[];
  prefixText?: string;
};

export type ChatInputMediaInsertItem = {
  kind: "video" | "audio";
  name: string;
  source: string;
  mimeType?: string;
};

let mountedListeners = 0;
const pendingImages: ChatInputImageInsertBatch[] = [];
const pendingMedia: ChatInputMediaInsertItem[] = [];

/**
 * Dispatch image chips into the chat input.
 * Buffers into a queue when ChatInput is unmounted (e.g. while browsing Media Library),
 * flushing as soon as ChatInput mounts.
 */
export const dispatchChatInputImages = (
  images: ChatInputImageInsertItem[],
  options?: { prefixText?: string },
): void => {
  const valid = images.filter(
    (item) =>
      typeof item?.dataUrl === "string" &&
      item.dataUrl.startsWith("data:image/"),
  );
  if (valid.length === 0) return;
  const prefixText = options?.prefixText?.trim() || undefined;
  const batch: ChatInputImageInsertBatch = {
    images: valid,
    ...(prefixText ? { prefixText } : {}),
  };

  if (mountedListeners === 0) {
    pendingImages.push(batch);
  }
  if (typeof window !== "undefined" && typeof CustomEvent === "function") {
    window.dispatchEvent(
      new CustomEvent(CHAT_INPUT_INSERT_IMAGES_EVENT, {
        detail: batch,
      }),
    );
  }
};

/**
 * Dispatch video/audio media chips into the chat input.
 * Buffers into a queue when ChatInput is unmounted so switching back to chat
 * never drops the media attachment.
 */
export const dispatchChatInputMedia = (
  media: ChatInputMediaInsertItem[],
): void => {
  const valid = media.filter(
    (item) =>
      (item?.kind === "video" || item?.kind === "audio") &&
      typeof item?.source === "string" &&
      item.source.trim() !== "",
  );
  if (valid.length === 0) return;

  if (mountedListeners === 0) {
    pendingMedia.push(...valid);
  }
  if (typeof window !== "undefined" && typeof CustomEvent === "function") {
    window.dispatchEvent(
      new CustomEvent(CHAT_INPUT_INSERT_MEDIA_EVENT, {
        detail: { media: valid },
      }),
    );
  }
};

export const subscribeChatInputInsert = (handlers: {
  onImages: (
    images: ChatInputImageInsertItem[],
    prefixText?: string,
  ) => void;
  onMedia: (media: ChatInputMediaInsertItem[]) => void;
}): (() => void) => {
  mountedListeners += 1;

  if (pendingImages.length > 0 || pendingMedia.length > 0) {
    const queuedImages = pendingImages.splice(0, pendingImages.length);
    const queuedMedia = pendingMedia.splice(0, pendingMedia.length);
    queueMicrotask(() => {
      for (const batch of queuedImages) {
        if (batch.images.length > 0) {
          handlers.onImages(batch.images, batch.prefixText);
        }
      }
      if (queuedMedia.length > 0) {
        handlers.onMedia(queuedMedia);
      }
    });
  }

  if (typeof window === "undefined") {
    return () => {
      mountedListeners = Math.max(0, mountedListeners - 1);
    };
  }

  const handleImagesEvent = (event: Event): void => {
    const detail = (
      event as CustomEvent<{
        images?: Array<{ name?: unknown; dataUrl?: unknown }>;
        prefixText?: unknown;
      }>
    ).detail;
    const rawImages = Array.isArray(detail?.images) ? detail.images : [];
    const valid = rawImages
      .filter(
        (item): item is { name?: string; dataUrl: string } =>
          typeof item?.dataUrl === "string" &&
          item.dataUrl.startsWith("data:image/"),
      )
      .map((item) => ({
        name:
          typeof item.name === "string" && item.name.trim()
            ? item.name.trim()
            : "image.png",
        dataUrl: item.dataUrl,
      }));
    const prefixText =
      typeof detail?.prefixText === "string" && detail.prefixText.trim()
        ? detail.prefixText.trim()
        : undefined;
    if (valid.length > 0) {
      handlers.onImages(valid, prefixText);
    }
  };

  const handleMediaEvent = (event: Event): void => {
    const detail = (
      event as CustomEvent<{
        media?: Array<{
          kind?: unknown;
          name?: unknown;
          source?: unknown;
          mimeType?: unknown;
        }>;
      }>
    ).detail;
    const rawMedia = Array.isArray(detail?.media) ? detail.media : [];
    const valid = rawMedia
      .filter(
        (
          item,
        ): item is {
          kind: "video" | "audio";
          name?: string;
          source: string;
          mimeType?: string;
        } =>
          (item?.kind === "video" || item?.kind === "audio") &&
          typeof item?.source === "string" &&
          item.source.trim() !== "",
      )
      .map((item) => ({
        kind: item.kind,
        name:
          typeof item.name === "string" && item.name.trim()
            ? item.name.trim()
            : item.kind === "video"
              ? "video.mp4"
              : "audio.mp3",
        source: item.source.trim(),
        ...(typeof item.mimeType === "string" && item.mimeType.trim()
          ? { mimeType: item.mimeType.trim() }
          : {}),
      }));
    if (valid.length > 0) {
      handlers.onMedia(valid);
    }
  };

  window.addEventListener(CHAT_INPUT_INSERT_IMAGES_EVENT, handleImagesEvent);
  window.addEventListener(CHAT_INPUT_INSERT_MEDIA_EVENT, handleMediaEvent);
  return () => {
    mountedListeners = Math.max(0, mountedListeners - 1);
    window.removeEventListener(
      CHAT_INPUT_INSERT_IMAGES_EVENT,
      handleImagesEvent,
    );
    window.removeEventListener(CHAT_INPUT_INSERT_MEDIA_EVENT, handleMediaEvent);
  };
};
