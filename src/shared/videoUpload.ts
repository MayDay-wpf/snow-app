export type VideoUploadConfig = {
  supportsVideo: boolean;
  videoUploadUrl: string;
};

export type ChatVideoUploadInput = {
  profileName: string;
  fileName: string;
  mimeType?: string;
  filePath?: string;
  data?: Uint8Array;
  uploadId?: string;
};

export type ChatVideoUploadResult = {
  localSource: string;
  remoteUrl: string;
  fileId: string;
  sizeBytes: number;
  cached: boolean;
  cancelled: boolean;
};

export const parseVideoUploadConfig = (
  configJson: string | null | undefined,
): VideoUploadConfig => {
  if (!configJson || !configJson.trim()) {
    return { supportsVideo: false, videoUploadUrl: "" };
  }
  try {
    const parsed: unknown = JSON.parse(configJson);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return { supportsVideo: false, videoUploadUrl: "" };
    }
    const snowcfg = (parsed as Record<string, unknown>).snowcfg;
    if (
      typeof snowcfg !== "object" ||
      snowcfg === null ||
      Array.isArray(snowcfg)
    ) {
      return { supportsVideo: false, videoUploadUrl: "" };
    }
    const record = snowcfg as Record<string, unknown>;
    return {
      supportsVideo: record.supportsVideo === true,
      videoUploadUrl:
        typeof record.videoUploadUrl === "string"
          ? record.videoUploadUrl.trim()
          : "",
    };
  } catch {
    return { supportsVideo: false, videoUploadUrl: "" };
  }
};

export const isVideoUploadEnabled = (
  configJson: string | null | undefined,
): boolean => {
  const config = parseVideoUploadConfig(configJson);
  return config.supportsVideo && config.videoUploadUrl.length > 0;
};

export const validateVideoUploadConfig = (
  config: VideoUploadConfig,
): "required" | "invalid" | null => {
  if (!config.supportsVideo) {
    return null;
  }
  const url = config.videoUploadUrl.trim();
  if (!url) {
    return "required";
  }
  return /^https?:\/\/[^\s/]+/i.test(url) ? null : "invalid";
};
