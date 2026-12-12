import { localImageProxyUrl } from "../../../../utils/imageProxyUrl.ts";
import {
  deduplicateNativeToolCitations,
  settleInProgressNativeToolActivities,
  type NativeToolActivity,
  type NativeToolCitation,
  type NativeToolKind,
  type NativeToolProvider,
  type NativeToolStatus,
} from "../../../../../shared/nativeTools.ts";

export const MAX_FALLBACK_JSON_CHARS = 2400;

export type WebSearchActionKind =
  | "search"
  | "open_page"
  | "find_in_page"
  | "other";

export type NormalizedNativeToolSource = {
  url: string;
  title: string;
  domain: string;
  snippet?: string;
};

export type NormalizedNativeToolCitation = NativeToolCitation & {
  isUrlCitation: boolean;
  safeUrl?: string;
  displayDomain?: string;
  displayTitle: string;
  fileLabel?: string;
};

export type NativeToolCardViewModel = {
  id: string;
  kind: NativeToolKind;
  rawType: string;
  provider: NativeToolProvider;
  status: NativeToolStatus;
  kindLabelKey: string;
  statusLabelKey: string;
  summaryText: string;
  action?: string;
  webSearchAction?: WebSearchActionKind;
  webSearchActionLabelKey?: string;
  queries: string[];
  targetUrl?: string;
  targetLabel?: string;
  pattern?: string;
  sources: NormalizedNativeToolSource[];
  containerId?: string;
  code?: string;
  logOutputs: string[];
  textOutputs: string[];
  imageOutputs: Array<{
    src: string;
    alt: string;
    path?: string;
    mimeType?: string;
    prompt?: string;
  }>;
  fileOutputs: Array<{ fileId?: string; filename?: string; text?: string }>;
  serverLabel?: string;
  toolName?: string;
  formattedArguments?: string;
  tools: Array<{ name: string; description?: string }>;
  error?: string;
  prompt?: string;
  formattedRawFallback?: string;
};

export type NativeToolActivityGroupViewModel = {
  activities: NativeToolCardViewModel[];
  citations: NormalizedNativeToolCitation[];
  totalCount: number;
  citationCount: number;
  isRunning: boolean;
  hasError: boolean;
  hasContent: boolean;
  kindCounts: Array<{ kind: NativeToolKind; count: number; labelKey: string }>;
};

const KIND_LABEL_KEYS: Record<NativeToolKind, string> = {
  web_search: "nativeTools.kind.webSearch",
  code_interpreter: "nativeTools.kind.codeInterpreter",
  image_generation: "nativeTools.kind.imageGeneration",
  file_search: "nativeTools.kind.fileSearch",
  video_read: "nativeTools.kind.videoRead",
  tool_search: "nativeTools.kind.toolSearch",
  mcp_call: "nativeTools.kind.mcpCall",
  mcp_list_tools: "nativeTools.kind.mcpListTools",
  unknown: "nativeTools.kind.unknown",
};

const STATUS_LABEL_KEYS: Record<NativeToolStatus, string> = {
  in_progress: "nativeTools.status.inProgress",
  completed: "nativeTools.status.completed",
  failed: "nativeTools.status.failed",
  incomplete: "nativeTools.status.incomplete",
};

const WEB_SEARCH_ACTION_LABEL_KEYS: Record<WebSearchActionKind, string> = {
  search: "nativeTools.webSearch.action.search",
  open_page: "nativeTools.webSearch.action.openPage",
  find_in_page: "nativeTools.webSearch.action.findInPage",
  other: "nativeTools.webSearch.action.other",
};

export const getNativeToolKindLabelKey = (kind: NativeToolKind): string =>
  KIND_LABEL_KEYS[kind] ?? KIND_LABEL_KEYS.unknown;

export const getNativeToolStatusLabelKey = (status: NativeToolStatus): string =>
  STATUS_LABEL_KEYS[status] ?? STATUS_LABEL_KEYS.completed;

export const isSafeHttpUrl = (value?: string | null): value is string => {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
};

export const isSafeImageSrc = (value?: string | null): value is string => {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (isSafeHttpUrl(trimmed)) return true;
  return /^data:image\/(?!svg(?:[+;,]|$))[a-z0-9.+-]+(?:;[^,]*)?,/i.test(
    trimmed,
  );
};

export const isSafeLibraryImagePath = (
  value?: string | null,
): value is string => {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("..") || /\s/.test(trimmed)) return false;
  return /^(image|upload)\/[^\s]+$/.test(trimmed);
};

export const extractDisplayDomain = (url: string): string => {
  try {
    return new URL(url.trim()).hostname.replace(/^www\./i, "") || url;
  } catch {
    return url;
  }
};

export const formatBoundedJson = (
  value: unknown,
  maxChars: number = MAX_FALLBACK_JSON_CHARS,
): string => {
  if (value === undefined || value === null) return "";
  let text = "";
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return "";
    try {
      text = JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      text = trimmed;
    }
  } else {
    try {
      text = JSON.stringify(value, null, 2);
    } catch {
      text = String(value);
    }
  }
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}\n… (truncated)`;
};

const truncatePreview = (text: string, maxChars = 72): string => {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, maxChars - 1)}…`;
};

const normalizeQueries = (activity: NativeToolActivity): string[] => {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const candidate of [
    ...(activity.queries ?? []),
    ...(activity.query ? [activity.query] : []),
  ]) {
    const trimmed = candidate.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
};

const normalizeSources = (
  activity: NativeToolActivity,
): NormalizedNativeToolSource[] => {
  if (!activity.sources?.length) return [];
  const seen = new Set<string>();
  const sources: NormalizedNativeToolSource[] = [];
  for (const source of activity.sources) {
    if (!isSafeHttpUrl(source.url)) continue;
    const url = source.url.trim();
    if (seen.has(url)) continue;
    seen.add(url);
    const domain = source.domain?.trim() || extractDisplayDomain(url);
    const title = source.title?.trim() || domain;
    sources.push({
      url,
      title,
      domain,
      ...(source.snippet?.trim() ? { snippet: source.snippet.trim() } : {}),
    });
  }
  return sources;
};

const normalizeWebSearchAction = (
  action?: string,
  queries?: readonly string[],
  targetUrl?: string,
  pattern?: string,
): WebSearchActionKind => {
  switch (action) {
    case "search":
    case "open_page":
    case "find_in_page":
    case "other":
      return action;
    default:
      if (pattern) return "find_in_page";
      if (targetUrl && (!queries || queries.length === 0)) return "open_page";
      if (queries && queries.length > 0) return "search";
      return "other";
  }
};

export const normalizeNativeToolActivities = (
  activities: readonly NativeToolActivity[] | undefined,
  options: {
    isStreaming?: boolean;
    messageStatus?: string | null;
  } = {},
): NativeToolActivity[] => {
  if (!activities?.length) return [];
  const effectiveLive =
    Boolean(options.isStreaming) &&
    (options.messageStatus === undefined || options.messageStatus === "sending");
  if (effectiveLive) {
    return [...activities];
  }
  const terminalStatus =
    options.messageStatus === "sending"
      ? "incomplete"
      : (options.messageStatus ?? "incomplete");
  return settleInProgressNativeToolActivities(activities, terminalStatus);
};

const buildCardViewModel = (
  activity: NativeToolActivity,
): NativeToolCardViewModel => {
  const queries = normalizeQueries(activity);
  const sources = normalizeSources(activity);
  const safeTargetUrl = isSafeHttpUrl(activity.targetUrl)
    ? activity.targetUrl.trim()
    : undefined;
  const targetLabel =
    safeTargetUrl ??
    (activity.targetUrl?.trim() ? activity.targetUrl.trim() : undefined);

  const logOutputs: string[] = [];
  const textOutputs: string[] = [];
  const imageOutputs: Array<{
    src: string;
    alt: string;
    path?: string;
    mimeType?: string;
    prompt?: string;
  }> = [];
  const fileOutputs: Array<{
    fileId?: string;
    filename?: string;
    text?: string;
  }> = [];

  for (const output of activity.outputs ?? []) {
    if (output.type === "logs" && output.text) {
      logOutputs.push(output.text);
    } else if (output.type === "text" && output.text) {
      textOutputs.push(output.text);
    } else if (output.type === "image") {
      const safePath = isSafeLibraryImagePath(output.path)
        ? output.path.trim()
        : undefined;
      const candidateSrc = safePath
        ? localImageProxyUrl(safePath)
        : [output.dataUrl, output.url].find((candidate) =>
            isSafeImageSrc(candidate),
          );
      if (candidateSrc) {
        imageOutputs.push({
          src: candidateSrc.trim(),
          alt: output.filename?.trim() || "Generated image",
          ...(safePath ? { path: safePath } : {}),
          ...(output.mimeType?.trim() ? { mimeType: output.mimeType.trim() } : {}),
          ...(activity.prompt?.trim() ? { prompt: activity.prompt.trim() } : {}),
        });
      }
    } else if (output.type === "file") {
      fileOutputs.push({
        ...(output.fileId ? { fileId: output.fileId } : {}),
        ...(output.filename ? { filename: output.filename } : {}),
        ...(output.text ? { text: output.text } : {}),
      });
    }
  }

  const formattedArguments = activity.argumentsJson
    ? formatBoundedJson(activity.argumentsJson)
    : undefined;

  let webSearchAction: WebSearchActionKind | undefined;
  let webSearchActionLabelKey: string | undefined;
  if (activity.kind === "web_search") {
    webSearchAction = normalizeWebSearchAction(
      activity.action,
      queries,
      safeTargetUrl,
      activity.pattern,
    );
    webSearchActionLabelKey = WEB_SEARCH_ACTION_LABEL_KEYS[webSearchAction];
  }

  const rawAction =
    activity.action?.trim() ||
    (activity.rawItem &&
    typeof activity.rawItem.action === "object" &&
    activity.rawItem.action !== null &&
    typeof (activity.rawItem.action as Record<string, unknown>).type === "string"
      ? String((activity.rawItem.action as Record<string, unknown>).type).trim()
      : undefined);

  let formattedRawFallback: string | undefined;
  if (activity.kind === "unknown") {
    const rawPayload =
      activity.rawItem ??
      (activity.outputs?.length ? { outputs: activity.outputs } : undefined);
    const formatted = formatBoundedJson(rawPayload);
    if (formatted) {
      formattedRawFallback = formatted;
    }
  }

  let summaryText = "";
  switch (activity.kind) {
    case "web_search":
      summaryText =
        queries[0] ||
        (safeTargetUrl ? extractDisplayDomain(safeTargetUrl) : "") ||
        activity.pattern ||
        (sources.length > 0 ? `${sources[0].domain}` : "");
      break;
    case "code_interpreter":
      summaryText =
        activity.containerId ||
        (activity.code ? truncatePreview(activity.code.split(/\r?\n/, 1)[0]) : "");
      break;
    case "image_generation":
      summaryText =
        imageOutputs.length > 0
          ? imageOutputs[0].alt
          : "";
      break;
    case "file_search":
      summaryText =
        queries[0] ||
        fileOutputs[0]?.filename ||
        fileOutputs[0]?.fileId ||
        "";
      break;
    case "video_read":
      summaryText =
        queries[0] ||
        (safeTargetUrl ? extractDisplayDomain(safeTargetUrl) : targetLabel) ||
        "";
      break;
    case "mcp_call":
      summaryText = [activity.serverLabel, activity.toolName]
        .filter(Boolean)
        .join(" · ");
      break;
    case "mcp_list_tools":
      summaryText = [
        activity.serverLabel,
        activity.tools?.length ? `${activity.tools.length}` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      break;
    case "tool_search":
      summaryText =
        queries[0] ||
        (activity.tools?.length
          ? activity.tools
              .slice(0, 3)
              .map((tool) => tool.name)
              .join(", ")
          : "");
      break;
    default:
      summaryText = [activity.rawType, activity.toolName]
        .filter(Boolean)
        .join(" · ");
      break;
  }

  return {
    id: activity.id,
    kind: activity.kind,
    rawType: activity.rawType,
    provider: activity.provider,
    status: activity.status,
    kindLabelKey: getNativeToolKindLabelKey(activity.kind),
    statusLabelKey: getNativeToolStatusLabelKey(activity.status),
    summaryText,
    ...(rawAction ? { action: rawAction } : {}),
    ...(webSearchAction ? { webSearchAction, webSearchActionLabelKey } : {}),
    queries,
    ...(safeTargetUrl ? { targetUrl: safeTargetUrl } : {}),
    ...(targetLabel ? { targetLabel } : {}),
    ...(activity.pattern ? { pattern: activity.pattern } : {}),
    sources,
    ...(activity.containerId ? { containerId: activity.containerId } : {}),
    ...(activity.code ? { code: activity.code } : {}),
    logOutputs,
    textOutputs,
    imageOutputs,
    fileOutputs,
    ...(activity.serverLabel ? { serverLabel: activity.serverLabel } : {}),
    ...(activity.toolName ? { toolName: activity.toolName } : {}),
    ...(formattedArguments ? { formattedArguments } : {}),
    tools: activity.tools ?? [],
    ...(activity.error ? { error: activity.error } : {}),
    ...(activity.prompt ? { prompt: activity.prompt } : {}),
    ...(formattedRawFallback ? { formattedRawFallback } : {}),
  };
};

const normalizeCitationsForView = (
  citations: readonly NativeToolCitation[] | undefined,
): NormalizedNativeToolCitation[] => {
  if (!citations?.length) return [];
  const deduped = deduplicateNativeToolCitations(citations);
  return deduped.map((citation) => {
    const safeUrl = isSafeHttpUrl(citation.url) ? citation.url.trim() : undefined;
    const displayDomain = safeUrl
      ? citation.domain?.trim() || extractDisplayDomain(safeUrl)
      : undefined;
    const fileLabel = [
      citation.filename?.trim() || citation.fileId?.trim(),
      citation.containerId?.trim(),
    ]
      .filter(Boolean)
      .join(" · ");
    const displayTitle =
      citation.title?.trim() ||
      displayDomain ||
      fileLabel ||
      citation.quote?.trim() ||
      citation.text?.trim() ||
      citation.kind;
    return {
      ...citation,
      isUrlCitation: Boolean(safeUrl),
      ...(safeUrl ? { safeUrl } : {}),
      ...(displayDomain ? { displayDomain } : {}),
      displayTitle,
      ...(fileLabel ? { fileLabel } : {}),
    };
  });
};

export const buildNativeToolActivityGroupViewModel = (input: {
  activities?: readonly NativeToolActivity[];
  citations?: readonly NativeToolCitation[];
  isStreaming?: boolean;
  messageStatus?: string | null;
}): NativeToolActivityGroupViewModel => {
  const settledActivities = normalizeNativeToolActivities(input.activities, {
    isStreaming: input.isStreaming,
    messageStatus: input.messageStatus,
  });
  const activities = settledActivities.map(buildCardViewModel);
  const citations = normalizeCitationsForView(input.citations);

  const countsMap = new Map<NativeToolKind, number>();
  for (const item of activities) {
    countsMap.set(item.kind, (countsMap.get(item.kind) ?? 0) + 1);
  }
  const kindCounts = Array.from(countsMap.entries()).map(([kind, count]) => ({
    kind,
    count,
    labelKey: getNativeToolKindLabelKey(kind),
  }));

  const isRunning = activities.some((item) => item.status === "in_progress");
  const hasError = activities.some((item) => item.status === "failed");

  return {
    activities,
    citations,
    totalCount: activities.length,
    citationCount: citations.length,
    isRunning,
    hasError,
    hasContent: activities.length > 0 || citations.length > 0,
    kindCounts,
  };
};
