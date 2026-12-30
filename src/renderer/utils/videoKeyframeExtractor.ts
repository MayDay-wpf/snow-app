export type ExtractedKeyframe = {
  timestampSeconds: number;
  timestampLabel: string;
  dataUrl: string;
};

export type ExtractedVideoKeyframes = {
  durationSeconds: number;
  frames: ExtractedKeyframe[];
  caption: string;
};

/** 将秒数格式化为 `MM:SS` 或 `HH:MM:SS`（用于模型时间轴标注）。 */
export const formatKeyframeTimestamp = (seconds: number): string => {
  if (!Number.isFinite(seconds) || seconds <= 0) return "00:00";
  const whole = Math.floor(seconds);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
};

/** 带十分位秒的时间戳（如 00:01.5），用于关键帧查看器展示。 */
export const formatKeyframeTimestampPrecise = (seconds: number): string => {
  if (!Number.isFinite(seconds) || seconds <= 0) return "00:00.0";
  const totalTenths = Math.round(seconds * 10);
  const whole = Math.floor(totalTenths / 10);
  const tenths = totalTenths % 10;
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const base =
    h > 0
      ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
      : `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${base}.${tenths}`;
};

/**
 * 计算均匀抽帧时间点：
 * - 无效/零时长返回 `[0]`；
 * - 短视频（<=3s）按秒级采样最多 `maxFrames` 帧；
 * - 常规视频在 `[4%, 96%]` 区间内采样 4..=maxFrames 帧，避免首尾纯黑帧。
 */
export const computeSampleTimestamps = (
  durationSeconds: number,
  maxFrames = 10,
): number[] => {
  const safeMax = Math.max(1, Math.floor(maxFrames));
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return [0];
  }
  if (durationSeconds <= 3) {
    const count = Math.min(safeMax, Math.max(1, Math.ceil(durationSeconds)));
    if (count === 1) {
      return [
        Math.min(durationSeconds * 0.5, Math.max(0, durationSeconds - 0.05)),
      ];
    }
    const end = durationSeconds * 0.9;
    return Array.from({ length: count }, (_, idx) =>
      Number(((end * idx) / (count - 1)).toFixed(2)),
    );
  }
  const count = Math.min(safeMax, Math.max(4, Math.ceil(durationSeconds / 15)));
  const start = durationSeconds * 0.04;
  const end = durationSeconds * 0.96;
  return Array.from({ length: count }, (_, idx) =>
    Number((start + ((end - start) * idx) / (count - 1)).toFixed(2)),
  );
};

export const buildKeyframeCaption = (
  fileName: string,
  durationSeconds: number,
  timestamps: readonly number[],
): string => {
  const safeName = fileName.trim() || "video";
  const durLabel = formatKeyframeTimestamp(durationSeconds);
  const tsList = timestamps.map(formatKeyframeTimestamp).join(", ");
  return `[Video keyframes: ${safeName} (${durLabel}), ${timestamps.length} frames sampled at ${tsList}]`;
};

export const buildKeyframeImageName = (
  fileName: string,
  timestampLabel: string,
): string => {
  const base = (fileName.trim() || "video").replace(/\.[^./\\]+$/, "");
  const safeTs = timestampLabel.replace(/:/g, "-");
  return `${base || "video"}@${safeTs}.jpg`;
};

const waitForMediaEvent = (
  el: HTMLVideoElement,
  eventName: string,
  timeoutMs: number,
): Promise<void> =>
  new Promise((resolve, reject) => {
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Timed out waiting for ${eventName}`));
    }, timeoutMs);

    const onSuccess = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("Video decoding error"));
    };
    const cleanup = () => {
      window.clearTimeout(timer);
      el.removeEventListener(eventName, onSuccess);
      el.removeEventListener("error", onError);
    };

    el.addEventListener(eventName, onSuccess, { once: true });
    el.addEventListener("error", onError, { once: true });
  });

/**
 * 零外部依赖（基于 Chromium <video> + <canvas>）抽取带时间戳的关键帧 JPEG。
 * 用于 >20 MB 大视频或非原生视频接口（中转站/Claude/GPT 等）的通用视觉降级。
 */
export const extractVideoKeyframes = async (options: {
  src: string;
  fileName?: string;
  maxFrames?: number;
  maxWidth?: number;
  quality?: number;
  timeoutMs?: number;
}): Promise<ExtractedVideoKeyframes> => {
  const {
    src,
    fileName = "video.mp4",
    maxFrames = 10,
    maxWidth = 768,
    quality = 0.78,
    timeoutMs = 15000,
  } = options;

  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.crossOrigin = "anonymous";

  try {
    const metadataPromise = waitForMediaEvent(
      video,
      "loadedmetadata",
      timeoutMs,
    );
    video.src = src;
    await metadataPromise;

    const durationSeconds = Number.isFinite(video.duration)
      ? video.duration
      : 0;
    const timestamps = computeSampleTimestamps(durationSeconds, maxFrames);
    const rawW = video.videoWidth > 0 ? video.videoWidth : 640;
    const rawH = video.videoHeight > 0 ? video.videoHeight : 360;
    const scale = Math.min(1, maxWidth / rawW);
    const width = Math.max(1, Math.round(rawW * scale));
    const height = Math.max(1, Math.round(rawH * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Canvas 2D context unavailable");
    }

    const frames: ExtractedKeyframe[] = [];
    for (const ts of timestamps) {
      const targetTime =
        durationSeconds > 0
          ? Math.max(0, Math.min(ts, Math.max(0, durationSeconds - 0.05)))
          : 0;
      const seekPromise = waitForMediaEvent(video, "seeked", 5000);
      video.currentTime = targetTime;
      await seekPromise;
      ctx.drawImage(video, 0, 0, width, height);
      const dataUrl = canvas.toDataURL("image/jpeg", quality);
      if (dataUrl.startsWith("data:image/")) {
        frames.push({
          timestampSeconds: targetTime,
          timestampLabel: formatKeyframeTimestamp(targetTime),
          dataUrl,
        });
      }
    }

    if (frames.length === 0) {
      throw new Error("No video frames could be extracted");
    }

    const caption = buildKeyframeCaption(
      fileName,
      durationSeconds,
      frames.map((f) => f.timestampSeconds),
    );
    return { durationSeconds, frames, caption };
  } finally {
    video.pause();
    video.removeAttribute("src");
    video.load();
  }
};
