export const SNOW_NATIVE_TOOL_SNAPSHOT_BLOCK_TYPE = "snow_native_tool_snapshot";
export const MAX_INLINE_MEDIA_BYTES = 20 * 1024 * 1024;

export const SUPPORTED_VIDEO_EXTENSIONS = [
  ".mp4",
  ".webm",
  ".mov",
  ".m4v",
  ".avi",
  ".mkv",
] as const;

export const SUPPORTED_AUDIO_EXTENSIONS = [
  ".mp3",
  ".wav",
  ".m4a",
  ".ogg",
  ".flac",
  ".aac",
] as const;

export type NativeToolKind =
  | "web_search"
  | "code_interpreter"
  | "image_generation"
  | "file_search"
  | "video_read"
  | "mcp_call"
  | "mcp_list_tools"
  | "unknown";

export type NativeToolStatus =
  | "in_progress"
  | "completed"
  | "failed"
  | "incomplete";

export type NativeToolProvider = "responses" | "gemini" | "anthropic";

export type NativeToolSource = {
  title?: string;
  url: string;
  domain?: string;
  snippet?: string;
};

export type NativeToolOutputItem = {
  type: "logs" | "image" | "text" | "file";
  text?: string;
  url?: string;
  mimeType?: string;
  fileId?: string;
  filename?: string;
  /** Optional raw data URL or base64 payload (for image_generation / code_interpreter images). */
  dataUrl?: string;
  /** Persisted media library relative path (e.g. `image/YYYY-MM-DD/img-....png`). */
  path?: string;
};

export type NativeToolCitationKind =
  | "url_citation"
  | "file_citation"
  | "file_path"
  | "container_file_citation"
  | "grounding_support"
  | "web_search_result_location";

export type NativeToolCitation = {
  id: string;
  kind: NativeToolCitationKind;
  url?: string;
  title?: string;
  domain?: string;
  fileId?: string;
  filename?: string;
  containerId?: string;
  startIndex?: number;
  endIndex?: number;
  quote?: string;
  text?: string;
};

export type NativeToolActivity = {
  id: string;
  kind: NativeToolKind;
  rawType: string;
  provider: NativeToolProvider;
  status: NativeToolStatus;
  outputIndex?: number;
  /** Web search action: "search" | "open_page" | "find_in_page" | "other". */
  action?: string;
  query?: string;
  queries?: string[];
  targetUrl?: string;
  pattern?: string;
  sources?: NativeToolSource[];
  code?: string;
  containerId?: string;
  outputs?: NativeToolOutputItem[];
  serverLabel?: string;
  toolName?: string;
  argumentsJson?: string;
  tools?: Array<{ name: string; description?: string }>;
  error?: string;
  /** Optional revised/effective prompt returned by native image generation. */
  prompt?: string;
  /** Sanitized, size-bounded fallback metadata for unknown `*_call` rendering (huge base64 omitted). */
  rawItem?: Record<string, unknown>;
};

export type NativeToolEventsSnapshot = {
  activities: NativeToolActivity[];
  citations: NativeToolCitation[];
};

export type WebSearchMode = "off" | "cached" | "live";

export type FileSearchConfig = {
  enabled: boolean;
  vectorStoreIds: string[];
  maxNumResults?: number;
};

export type ResponsesNativeToolsConfig = {
  webSearch: WebSearchMode;
  codeInterpreter: boolean;
  imageGeneration: boolean;
  fileSearch: FileSearchConfig;
  videoRead: boolean;
};

export type ResponsesNativeToolsOverride = {
  webSearch?: WebSearchMode;
  codeInterpreter?: boolean;
  imageGeneration?: boolean;
  fileSearch?: Partial<FileSearchConfig>;
  videoRead?: boolean;
  googleSearch?: boolean;
  anthropicWebSearch?: boolean;
};

const VALID_KINDS = new Set<NativeToolKind>([
  "web_search",
  "code_interpreter",
  "image_generation",
  "file_search",
  "video_read",
  "mcp_call",
  "mcp_list_tools",
  "unknown",
]);

const VALID_STATUSES = new Set<NativeToolStatus>([
  "in_progress",
  "completed",
  "failed",
  "incomplete",
]);

const VALID_PROVIDERS = new Set<NativeToolProvider>([
  "responses",
  "gemini",
  "anthropic",
]);

const VALID_CITATION_KINDS = new Set<NativeToolCitationKind>([
  "url_citation",
  "file_citation",
  "file_path",
  "container_file_citation",
  "grounding_support",
  "web_search_result_location",
]);

const VALID_OUTPUT_TYPES = new Set<NativeToolOutputItem["type"]>([
  "logs",
  "image",
  "text",
  "file",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asOptionalString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const asOptionalNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

export const createDefaultResponsesNativeToolsConfig =
  (): ResponsesNativeToolsConfig => ({
    webSearch: "off",
    codeInterpreter: false,
    imageGeneration: false,
    fileSearch: {
      enabled: false,
      vectorStoreIds: [],
    },
    videoRead: false,
  });

export const parseWebSearchMode = (value: unknown): WebSearchMode | undefined => {
  if (value === true) return "live";
  if (value === false) return "off";
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "off" || normalized === "false" || normalized === "disabled") {
    return "off";
  }
  if (normalized === "cached") {
    return "cached";
  }
  if (normalized === "live" || normalized === "true" || normalized === "enabled") {
    return "live";
  }
  return undefined;
};

export const parseVectorStoreIdsText = (text: string): string[] => {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of text.split(/[\s,;\r\n]+/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
};

export const normalizeVectorStoreIds = (value: unknown): string[] => {
  if (typeof value === "string") {
    return parseVectorStoreIdsText(value);
  }
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
};

const parseSnowcfg = (configJson: string | null | undefined): Record<string, unknown> | null => {
  if (!configJson || !configJson.trim()) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(configJson);
    return isRecord(parsed) && isRecord(parsed.snowcfg) ? parsed.snowcfg : null;
  } catch {
    return null;
  }
};

const applyFileSearchConfig = (
  target: FileSearchConfig,
  value: unknown,
): FileSearchConfig => {
  if (typeof value === "boolean") {
    return value
      ? { ...target, enabled: true }
      : { enabled: false, vectorStoreIds: [] };
  }
  if (!isRecord(value)) {
    return target;
  }
  const enabled =
    typeof value.enabled === "boolean" ? value.enabled : target.enabled;
  const rawIds = value.vectorStoreIds ?? value.vector_store_ids;
  const vectorStoreIds =
    rawIds !== undefined ? normalizeVectorStoreIds(rawIds) : target.vectorStoreIds;
  const rawMax = value.maxNumResults ?? value.max_num_results;
  const maxNumResults =
    typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax > 0
      ? Math.floor(rawMax)
      : target.maxNumResults;
  return {
    enabled,
    vectorStoreIds,
    ...(maxNumResults !== undefined ? { maxNumResults } : {}),
  };
};

export const parseResponsesNativeToolsConfig = (
  configJson: string | null | undefined,
): ResponsesNativeToolsConfig => {
  const result = createDefaultResponsesNativeToolsConfig();
  const snowcfg = parseSnowcfg(configJson);
  const raw = snowcfg?.responsesNativeTools;
  if (!isRecord(raw)) {
    return result;
  }
  const webSearch = parseWebSearchMode(raw.webSearch ?? raw.web_search);
  if (webSearch !== undefined) {
    result.webSearch = webSearch;
  }
  if (typeof (raw.codeInterpreter ?? raw.code_interpreter) === "boolean") {
    result.codeInterpreter = Boolean(raw.codeInterpreter ?? raw.code_interpreter);
  }
  if (typeof (raw.imageGeneration ?? raw.image_generation) === "boolean") {
    result.imageGeneration = Boolean(raw.imageGeneration ?? raw.image_generation);
  }
  if ((raw.fileSearch ?? raw.file_search) !== undefined) {
    result.fileSearch = applyFileSearchConfig(
      result.fileSearch,
      raw.fileSearch ?? raw.file_search,
    );
  }
  if (typeof (raw.videoRead ?? raw.video_read) === "boolean") {
    result.videoRead = Boolean(raw.videoRead ?? raw.video_read);
  }
  return result;
};

export const parseAnthropicWebSearchConfig = (
  configJson: string | null | undefined,
): boolean => {
  const snowcfg = parseSnowcfg(configJson);
  return snowcfg?.anthropicWebSearch === true;
};

export const parseGoogleSearchConfig = (
  configJson: string | null | undefined,
): boolean => {
  const snowcfg = parseSnowcfg(configJson);
  return snowcfg?.googleSearch === true;
};

export const mergeResponsesNativeToolsConfig = (
  base: ResponsesNativeToolsConfig,
  override:
    | Partial<ResponsesNativeToolsConfig>
    | ResponsesNativeToolsOverride
    | null
    | undefined,
): ResponsesNativeToolsConfig => {
  if (!override) {
    return {
      ...base,
      fileSearch: {
        ...base.fileSearch,
        vectorStoreIds: [...base.fileSearch.vectorStoreIds],
      },
    };
  }
  return {
    webSearch: override.webSearch ?? base.webSearch,
    codeInterpreter: override.codeInterpreter ?? base.codeInterpreter,
    imageGeneration: override.imageGeneration ?? base.imageGeneration,
    fileSearch: override.fileSearch
      ? applyFileSearchConfig(base.fileSearch, override.fileSearch)
      : {
          ...base.fileSearch,
          vectorStoreIds: [...base.fileSearch.vectorStoreIds],
        },
    videoRead: override.videoRead ?? base.videoRead,
  };
};

export const serializeResponsesNativeToolsOverride = (
  override: ResponsesNativeToolsOverride | null | undefined,
): string | undefined => {
  if (!override) {
    return undefined;
  }
  const payload: Record<string, unknown> = {};
  if (override.webSearch !== undefined) {
    payload.webSearch = override.webSearch;
  }
  if (override.codeInterpreter !== undefined) {
    payload.codeInterpreter = override.codeInterpreter;
  }
  if (override.imageGeneration !== undefined) {
    payload.imageGeneration = override.imageGeneration;
  }
  if (override.fileSearch !== undefined) {
    payload.fileSearch = override.fileSearch;
  }
  if (override.videoRead !== undefined) {
    payload.videoRead = override.videoRead;
  }
  if (override.googleSearch !== undefined) {
    payload.googleSearch = override.googleSearch;
  }
  if (override.anthropicWebSearch !== undefined) {
    payload.anthropicWebSearch = override.anthropicWebSearch;
  }
  return Object.keys(payload).length > 0 ? JSON.stringify(payload) : undefined;
};

export const hasAnyResponsesNativeToolEnabled = (
  config: ResponsesNativeToolsConfig,
): boolean =>
  config.webSearch !== "off" ||
  config.codeInterpreter ||
  config.imageGeneration ||
  (config.fileSearch.enabled && config.fileSearch.vectorStoreIds.length > 0) ||
  config.videoRead;

const normalizeSource = (value: unknown): NativeToolSource | null => {
  if (!isRecord(value)) return null;
  const url = asOptionalString(value.url);
  if (!url) return null;
  return {
    url,
    ...(asOptionalString(value.title) ? { title: asOptionalString(value.title) } : {}),
    ...(asOptionalString(value.domain) ? { domain: asOptionalString(value.domain) } : {}),
    ...(asOptionalString(value.snippet) ? { snippet: asOptionalString(value.snippet) } : {}),
  };
};

const normalizeOutputItem = (value: unknown): NativeToolOutputItem | null => {
  if (!isRecord(value)) return null;
  const itemType = value.type as NativeToolOutputItem["type"];
  if (!VALID_OUTPUT_TYPES.has(itemType)) return null;
  return {
    type: itemType,
    ...(asOptionalString(value.text) ? { text: asOptionalString(value.text) } : {}),
    ...(asOptionalString(value.url) ? { url: asOptionalString(value.url) } : {}),
    ...(asOptionalString(value.mimeType) ? { mimeType: asOptionalString(value.mimeType) } : {}),
    ...(asOptionalString(value.fileId) ? { fileId: asOptionalString(value.fileId) } : {}),
    ...(asOptionalString(value.filename) ? { filename: asOptionalString(value.filename) } : {}),
    ...(asOptionalString(value.dataUrl) ? { dataUrl: asOptionalString(value.dataUrl) } : {}),
    ...(asOptionalString(value.path) ? { path: asOptionalString(value.path) } : {}),
  };
};

const normalizeCitation = (value: unknown, fallbackIndex: number): NativeToolCitation | null => {
  if (!isRecord(value)) return null;
  const kind = value.kind as NativeToolCitationKind;
  if (!VALID_CITATION_KINDS.has(kind)) return null;
  const id = asOptionalString(value.id) ?? `cit-${fallbackIndex + 1}`;
  const startIndex = asOptionalNumber(value.startIndex);
  const endIndex = asOptionalNumber(value.endIndex);
  return {
    id,
    kind,
    ...(asOptionalString(value.url) ? { url: asOptionalString(value.url) } : {}),
    ...(asOptionalString(value.title) ? { title: asOptionalString(value.title) } : {}),
    ...(asOptionalString(value.domain) ? { domain: asOptionalString(value.domain) } : {}),
    ...(asOptionalString(value.fileId) ? { fileId: asOptionalString(value.fileId) } : {}),
    ...(asOptionalString(value.filename) ? { filename: asOptionalString(value.filename) } : {}),
    ...(asOptionalString(value.containerId)
      ? { containerId: asOptionalString(value.containerId) }
      : {}),
    ...(startIndex !== undefined ? { startIndex } : {}),
    ...(endIndex !== undefined ? { endIndex } : {}),
    ...(asOptionalString(value.quote) ? { quote: asOptionalString(value.quote) } : {}),
    ...(asOptionalString(value.text) ? { text: asOptionalString(value.text) } : {}),
  };
};

const normalizeActivity = (value: unknown): NativeToolActivity | null => {
  if (!isRecord(value)) return null;
  const id = asOptionalString(value.id);
  if (!id) return null;
  const kind = VALID_KINDS.has(value.kind as NativeToolKind)
    ? (value.kind as NativeToolKind)
    : "unknown";
  const provider = VALID_PROVIDERS.has(value.provider as NativeToolProvider)
    ? (value.provider as NativeToolProvider)
    : "responses";
  const status = VALID_STATUSES.has(value.status as NativeToolStatus)
    ? (value.status as NativeToolStatus)
    : "completed";
  const rawType = asOptionalString(value.rawType) ?? kind;

  const queries = Array.isArray(value.queries)
    ? value.queries.filter((q): q is string => typeof q === "string" && q.length > 0)
    : undefined;
  const sources = Array.isArray(value.sources)
    ? value.sources
        .map(normalizeSource)
        .filter((s): s is NativeToolSource => s !== null)
    : undefined;
  const outputs = Array.isArray(value.outputs)
    ? value.outputs
        .map(normalizeOutputItem)
        .filter((o): o is NativeToolOutputItem => o !== null)
    : undefined;
  const tools = Array.isArray(value.tools)
    ? value.tools
        .filter(isRecord)
        .map((tool) => {
          const name = asOptionalString(tool.name);
          if (!name) return null;
          const description = asOptionalString(tool.description);
          return description ? { name, description } : { name };
        })
        .filter((t): t is { name: string; description?: string } => t !== null)
    : undefined;
  const outputIndex = asOptionalNumber(value.outputIndex);

  return {
    id,
    kind,
    rawType,
    provider,
    status,
    ...(outputIndex !== undefined ? { outputIndex } : {}),
    ...(asOptionalString(value.action) ? { action: asOptionalString(value.action) } : {}),
    ...(asOptionalString(value.query) ? { query: asOptionalString(value.query) } : {}),
    ...(queries && queries.length > 0 ? { queries } : {}),
    ...(asOptionalString(value.targetUrl) ? { targetUrl: asOptionalString(value.targetUrl) } : {}),
    ...(asOptionalString(value.pattern) ? { pattern: asOptionalString(value.pattern) } : {}),
    ...(sources && sources.length > 0 ? { sources } : {}),
    ...(asOptionalString(value.code) ? { code: asOptionalString(value.code) } : {}),
    ...(asOptionalString(value.containerId)
      ? { containerId: asOptionalString(value.containerId) }
      : {}),
    ...(outputs && outputs.length > 0 ? { outputs } : {}),
    ...(asOptionalString(value.serverLabel)
      ? { serverLabel: asOptionalString(value.serverLabel) }
      : {}),
    ...(asOptionalString(value.toolName) ? { toolName: asOptionalString(value.toolName) } : {}),
    ...(asOptionalString(value.argumentsJson)
      ? { argumentsJson: asOptionalString(value.argumentsJson) }
      : {}),
    ...(tools && tools.length > 0 ? { tools } : {}),
    ...(asOptionalString(value.error) ? { error: asOptionalString(value.error) } : {}),
    ...(asOptionalString(value.prompt) ? { prompt: asOptionalString(value.prompt) } : {}),
    ...(isRecord(value.rawItem) ? { rawItem: value.rawItem } : {}),
  };
};

export const deduplicateNativeToolCitations = (
  citations: readonly NativeToolCitation[],
): NativeToolCitation[] => {
  const seen = new Set<string>();
  const deduped: NativeToolCitation[] = [];
  for (const citation of citations) {
    const key = JSON.stringify([
      citation.kind,
      citation.url ?? null,
      citation.fileId ?? null,
      citation.startIndex ?? null,
      citation.endIndex ?? null,
      citation.quote ?? null,
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(citation);
  }
  return deduped;
};

const mergeNativeToolActivity = (
  existing: NativeToolActivity,
  incoming: NativeToolActivity,
): NativeToolActivity => {
  const mergedQueries = (() => {
    const base = existing.queries ? [...existing.queries] : [];
    for (const q of incoming.queries ?? []) {
      if (q && !base.includes(q)) base.push(q);
    }
    return base.length > 0 ? base : undefined;
  })();

  const mergedSources = (() => {
    if (!incoming.sources || incoming.sources.length === 0) {
      return existing.sources;
    }
    const base = existing.sources ? existing.sources.map((s) => ({ ...s })) : [];
    for (const src of incoming.sources) {
      const prev = base.find((s) => s.url === src.url);
      if (prev) {
        if (!prev.title && src.title) prev.title = src.title;
        if (!prev.domain && src.domain) prev.domain = src.domain;
        if (!prev.snippet && src.snippet) prev.snippet = src.snippet;
      } else {
        base.push({ ...src });
      }
    }
    return base.length > 0 ? base : undefined;
  })();

  const kind = incoming.kind;
  const query =
    incoming.query ?? existing.query ?? mergedQueries?.[0];

  return {
    id: existing.id,
    kind,
    rawType: incoming.rawType || existing.rawType,
    provider: incoming.provider,
    status: incoming.status,
    ...(incoming.outputIndex !== undefined
      ? { outputIndex: incoming.outputIndex }
      : existing.outputIndex !== undefined
        ? { outputIndex: existing.outputIndex }
        : {}),
    ...(incoming.action ?? existing.action
      ? { action: incoming.action ?? existing.action }
      : {}),
    ...(query ? { query } : {}),
    ...(mergedQueries ? { queries: mergedQueries } : {}),
    ...(incoming.targetUrl ?? existing.targetUrl
      ? { targetUrl: incoming.targetUrl ?? existing.targetUrl }
      : {}),
    ...(incoming.pattern ?? existing.pattern
      ? { pattern: incoming.pattern ?? existing.pattern }
      : {}),
    ...(mergedSources ? { sources: mergedSources } : {}),
    ...(incoming.code ?? existing.code
      ? { code: incoming.code ?? existing.code }
      : {}),
    ...(incoming.containerId ?? existing.containerId
      ? { containerId: incoming.containerId ?? existing.containerId }
      : {}),
    ...(incoming.outputs && incoming.outputs.length > 0
      ? { outputs: incoming.outputs }
      : existing.outputs && existing.outputs.length > 0
        ? { outputs: existing.outputs }
        : {}),
    ...(incoming.serverLabel ?? existing.serverLabel
      ? { serverLabel: incoming.serverLabel ?? existing.serverLabel }
      : {}),
    ...(incoming.toolName ?? existing.toolName
      ? { toolName: incoming.toolName ?? existing.toolName }
      : {}),
    ...(incoming.argumentsJson ?? existing.argumentsJson
      ? { argumentsJson: incoming.argumentsJson ?? existing.argumentsJson }
      : {}),
    ...(incoming.tools && incoming.tools.length > 0
      ? { tools: incoming.tools }
      : existing.tools && existing.tools.length > 0
        ? { tools: existing.tools }
        : {}),
    ...(incoming.error ?? existing.error
      ? { error: incoming.error ?? existing.error }
      : {}),
    ...(incoming.prompt ?? existing.prompt
      ? { prompt: incoming.prompt ?? existing.prompt }
      : {}),
    ...(kind === "unknown" && (incoming.rawItem ?? existing.rawItem)
      ? { rawItem: incoming.rawItem ?? existing.rawItem }
      : {}),
  };
};

export const upsertNativeToolActivity = (
  activities: NativeToolActivity[],
  incoming: NativeToolActivity,
  indexById?: Map<string, number>,
): NativeToolActivity[] => {
  const existingIdx = indexById
    ? indexById.get(incoming.id)
    : activities.findIndex((item) => item.id === incoming.id);
  if (existingIdx !== undefined && existingIdx >= 0) {
    activities[existingIdx] = mergeNativeToolActivity(
      activities[existingIdx],
      incoming,
    );
  } else {
    if (indexById) {
      indexById.set(incoming.id, activities.length);
    }
    activities.push(incoming);
  }
  return activities;
};

export const deduplicateNativeToolActivities = (
  activities: readonly NativeToolActivity[],
): NativeToolActivity[] => {
  const deduped: NativeToolActivity[] = [];
  const indexById = new Map<string, number>();
  for (const activity of activities) {
    upsertNativeToolActivity(deduped, activity, indexById);
  }
  return deduped;
};

export const settleInProgressNativeToolActivities = (
  activities: readonly NativeToolActivity[],
  messageStatus?: string | null,
): NativeToolActivity[] => {
  if (messageStatus === "sending") {
    return [...activities];
  }
  const settledStatus: NativeToolStatus =
    messageStatus === "error" || messageStatus === "failed"
      ? "failed"
      : "incomplete";
  return activities.map((activity) =>
    activity.status === "in_progress"
      ? { ...activity, status: settledStatus }
      : activity,
  );
};

export type ParseSnapshotOptions = {
  settleForStatus?: string | null;
};

const normalizeSnapshotObject = (
  raw: Record<string, unknown>,
  options?: ParseSnapshotOptions,
): NativeToolEventsSnapshot | null => {
  const rawActivities = Array.isArray(raw.activities) ? raw.activities : [];
  const rawCitations = Array.isArray(raw.citations) ? raw.citations : [];
  let activities = deduplicateNativeToolActivities(
    rawActivities
      .map(normalizeActivity)
      .filter((item): item is NativeToolActivity => item !== null),
  );
  const citations = deduplicateNativeToolCitations(
    rawCitations
      .map((item, idx) => normalizeCitation(item, idx))
      .filter((item): item is NativeToolCitation => item !== null),
  );
  if (activities.length === 0 && citations.length === 0) {
    return null;
  }
  if (options?.settleForStatus !== undefined) {
    activities = settleInProgressNativeToolActivities(
      activities,
      options.settleForStatus,
    );
  }
  return { activities, citations };
};

export const parseNativeToolEventsSnapshot = (
  rawJson: string | null | undefined,
  options?: ParseSnapshotOptions,
): NativeToolEventsSnapshot | null => {
  if (!rawJson || !rawJson.trim()) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!isRecord(parsed)) {
      return null;
    }
    return normalizeSnapshotObject(parsed, options);
  } catch {
    return null;
  }
};

export const parseNativeToolSnapshotFromContentBlocksJson = (
  contentBlocksJson: string | null | undefined,
  options?: ParseSnapshotOptions,
): NativeToolEventsSnapshot | null => {
  if (!contentBlocksJson || !contentBlocksJson.trim()) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(contentBlocksJson);
    if (!Array.isArray(parsed)) {
      return null;
    }
    const activities: NativeToolActivity[] = [];
    const activityIndexById = new Map<string, number>();
    const citations: NativeToolCitation[] = [];
    for (const block of parsed) {
      if (!isRecord(block) || block.type !== SNOW_NATIVE_TOOL_SNAPSHOT_BLOCK_TYPE) {
        continue;
      }
      const snapshot = normalizeSnapshotObject(block, options);
      if (!snapshot) continue;
      for (const activity of snapshot.activities) {
        upsertNativeToolActivity(activities, activity, activityIndexById);
      }
      citations.push(...snapshot.citations);
    }
    if (activities.length === 0 && citations.length === 0) {
      return null;
    }
    return {
      activities,
      citations: deduplicateNativeToolCitations(citations),
    };
  } catch {
    return null;
  }
};

export const hasNativeToolSnapshotPayload = (input: {
  nativeToolEventsJson?: string | null;
  contentBlocksJson?: string | null;
}): boolean =>
  parseNativeToolEventsSnapshot(input.nativeToolEventsJson) !== null ||
  parseNativeToolSnapshotFromContentBlocksJson(input.contentBlocksJson) !== null;

const extractExtension = (pathOrName: string): string => {
  const trimmed = pathOrName.trim();
  const clean = /^(?:https?:\/\/|data:)/i.test(trimmed)
    ? trimmed.split(/[?#]/, 1)[0].trim().toLowerCase()
    : trimmed.toLowerCase();
  const lastSep = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const basename = lastSep >= 0 ? clean.slice(lastSep + 1) : clean;
  const dot = basename.lastIndexOf(".");
  return dot >= 0 ? basename.slice(dot) : "";
};

export const classifyMediaKindFromPath = (
  pathOrName: string,
): "video" | "audio" | null => {
  const ext = extractExtension(pathOrName);
  if ((SUPPORTED_VIDEO_EXTENSIONS as readonly string[]).includes(ext)) {
    return "video";
  }
  if ((SUPPORTED_AUDIO_EXTENSIONS as readonly string[]).includes(ext)) {
    return "audio";
  }
  return null;
};

export const isSupportedMediaExtension = (pathOrName: string): boolean =>
  classifyMediaKindFromPath(pathOrName) !== null;

const MEDIA_MIME_BY_EXT: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".m4v": "video/x-m4v",
  ".avi": "video/x-msvideo",
  ".mkv": "video/x-matroska",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
};

export const getMediaMimeTypeFromPath = (pathOrName: string): string | null => {
  const ext = extractExtension(pathOrName);
  return MEDIA_MIME_BY_EXT[ext] ?? null;
};

/**
 * Strip leaked OpenAI Private-Use-Area inline citation/entity tokens
 * (`\uE200...\uE201`, e.g. `citeturn873952view2`). While `streaming` is
 * true, also strip an unclosed trailing `\uE200...` fragment so partial tokens
 * do not flicker mid-stream.
 */
export const stripOpenAiInternalCitations = (
  content: string,
  streaming = false,
): string => {
  if (!content || !content.includes("\uE200")) {
    return content;
  }
  let cleaned = content.replace(/\uE200[^\uE201]*\uE201/g, "");
  if (streaming) {
    cleaned = cleaned.replace(/\uE200[^\uE201]*$/, "");
  }
  return cleaned;
};
