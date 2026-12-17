export const DRAWING_SET_REFERENCE_EVENT = "drawing:set-reference";
export const IMAGE_LIBRARY_CHANGED_EVENT = "image-library:changed";

export type DrawingReferencePayload = {
  path: string;
  mimeType?: string;
  openPanel?: boolean;
};

type QueuedDrawingRef = {
  path: string;
  mimeType: string;
};

let mountedDrawingListeners = 0;
const pendingDrawingRefs: QueuedDrawingRef[] = [];

/**
 * Dispatch a reference-image selection to the Drawing Workbench.
 * If the lazy DrawingPanelContent has not mounted yet, buffer the request so
 * it is flushed immediately on mount without dropping the first click.
 */
export const dispatchDrawingReference = (
  payload: DrawingReferencePayload,
): void => {
  if (!payload.path) {
    return;
  }
  const mimeType = payload.mimeType || "image/png";
  if (mountedDrawingListeners === 0) {
    // Keep selection order and repeated paths: one image may fill multiple
    // workflow roles. The mounted workbench owns provider-specific limits and deduplication.
    pendingDrawingRefs.push({ path: payload.path, mimeType });
  }
  if (typeof window !== "undefined" && typeof CustomEvent === "function") {
    window.dispatchEvent(
      new CustomEvent(DRAWING_SET_REFERENCE_EVENT, {
        detail: { ...payload, mimeType },
      }),
    );
  }
};

/**
 * Subscribe to `drawing:set-reference` inside DrawingPanelContent and flush any
 * references queued while the lazy tab was unmounted.
 */
export const subscribeDrawingReference = (
  onReference: (ref: { path: string; mimeType: string }) => void,
): (() => void) => {
  mountedDrawingListeners += 1;
  if (pendingDrawingRefs.length > 0) {
    const queued = pendingDrawingRefs.splice(0, pendingDrawingRefs.length);
    for (const item of queued) {
      onReference(item);
    }
  }

  if (typeof window === "undefined") {
    return () => {
      mountedDrawingListeners = Math.max(0, mountedDrawingListeners - 1);
    };
  }

  const handleSetReference = (event: Event): void => {
    const detail = (
      event as CustomEvent<{ path?: unknown; mimeType?: unknown }>
    ).detail;
    if (typeof detail?.path !== "string" || !detail.path) {
      return;
    }
    onReference({
      path: detail.path,
      mimeType:
        typeof detail.mimeType === "string" ? detail.mimeType : "image/png",
    });
  };

  window.addEventListener(DRAWING_SET_REFERENCE_EVENT, handleSetReference);
  return () => {
    mountedDrawingListeners = Math.max(0, mountedDrawingListeners - 1);
    window.removeEventListener(DRAWING_SET_REFERENCE_EVENT, handleSetReference);
  };
};

export const dispatchImageLibraryChanged = (): void => {
  if (typeof window !== "undefined" && typeof CustomEvent === "function") {
    window.dispatchEvent(new CustomEvent(IMAGE_LIBRARY_CHANGED_EVENT));
  }
};
