import {
  AlertCircle,
  AlertTriangle,
  ChevronRight,
  CircleAlert,
  ExternalLink,
  FileSearch,
  FileText,
  Film,
  Globe,
  Image as ImageIcon,
  Keyboard,
  Layers,
  Link2,
  ListTree,
  Loader2,
  Monitor,
  MousePointer2,
  Move,
  Search,
  Server,
  ShieldAlert,
  Sparkles,
  SquareTerminal,
  Terminal,
  Volume2,
  Wrench,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../../../i18n";
import { getFileTypeIcon } from "../../../../utils/fileIcons";
import { libraryMediaUrl, pluginMediaUrl } from "../../../../utils/pluginMediaUrl";
import { useToolCardStyle } from "../../../../utils/toolCardStyle";
import {
  SUPPORTED_AUDIO_EXTENSIONS,
  type NativeToolActivity,
  type NativeToolCitation,
  type NativeToolKind,
  type NativeToolStatus,
} from "../../../../../shared/nativeTools";
import { CodeHighlightView } from "../toolCalls/shared/CodeHighlightView";
import { JsonTreeView } from "../toolCalls/shared/JsonTreeView";
import { ToolCallNode } from "../toolCalls/shared/ToolCallNode";
import type { ChatConversationMessage } from "../utils/conversationTypes";
import { openInSystemBrowser, openLinkOpenMenu } from "./linkOpenMenu";
import {
  buildNativeToolActivityGroupViewModel,
  isSafeHttpUrl,
  type NativeToolCardViewModel,
} from "./nativeToolActivityModel";
import { NativeToolImageGallery } from "./NativeToolImageLightbox";

const COLLAPSE_MS = 220;

export type NativeToolActivityGroupProps = {
  activities?: readonly NativeToolActivity[];
  citations?: readonly NativeToolCitation[];
  isStreaming?: boolean;
  messageStatus?: ChatConversationMessage["status"];
  defaultOpen?: boolean;
  /** 同一轮用户消息里携带的可播放媒体源（`upload/...` 或本地路径），当模型返回的 video_read_call 未附带路径时兜底。 */
  fallbackMediaSource?: string;
};

const formatCountTemplate = (template: string, count: number): string =>
  template.replace("{count}", String(count));

const mapStatusToNodeStatus = (
  status: NativeToolStatus,
): "pending" | "running" | "completed" | "error" => {
  switch (status) {
    case "in_progress":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "error";
    case "incomplete":
      return "pending";
  }
};

const tryParseJson = (raw?: string): { ok: true; data: unknown } | { ok: false } => {
  if (!raw) return { ok: false };
  try {
    return { ok: true, data: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
};

const firstNonEmptyLine = (text?: string): string => {
  if (!text) return "";
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
};

const truncateInline = (text: string, max = 56): string =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

const isAudioTarget = (targetLabel?: string): boolean => {
  if (!targetLabel) return false;
  const lower = targetLabel.trim().toLowerCase().split(/[?#]/, 1)[0];
  return SUPPORTED_AUDIO_EXTENSIONS.some((ext) => lower.endsWith(ext));
};

type VideoTimelineRow = {
  timestamp: string | null;
  text: string;
};

const VIDEO_TS_RE =
  /^\s*(?:\[(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[-–—~]\s*\d{1,2}:\d{2}(?::\d{2})?)?)\]|(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[-–—~]\s*\d{1,2}:\d{2}(?::\d{2})?)?))\s*[:：\-–—]?\s*(.+)$/;

const parseVideoTimelineLines = (
  text: string,
): { hasTimestamps: boolean; rows: VideoTimelineRow[] } => {
  const rows: VideoTimelineRow[] = [];
  let hasTimestamps = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = trimmed.match(VIDEO_TS_RE);
    if (match) {
      hasTimestamps = true;
      rows.push({
        timestamp: (match[1] ?? match[2] ?? "").trim(),
        text: match[3].trim(),
      });
    } else {
      rows.push({ timestamp: null, text: trimmed });
    }
  }
  return { hasTimestamps, rows };
};

const parseTimestampToSeconds = (timestamp: string): number | null => {
  const match = timestamp.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!match) return null;
  const first = Number(match[1]);
  const second = Number(match[2]);
  if (!Number.isFinite(first) || !Number.isFinite(second)) return null;
  if (match[3] !== undefined) {
    const third = Number(match[3]);
    if (!Number.isFinite(third)) return null;
    return first * 3600 + second * 60 + third;
  }
  return first * 60 + second;
};

const resolvePlayableMediaSrc = (
  targetUrl?: string | null,
  targetLabel?: string | null,
  fallbackMediaSource?: string | null,
): string | undefined => {
  for (const candidate of [targetUrl, targetLabel, fallbackMediaSource]) {
    if (!candidate) continue;
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    const libUrl = libraryMediaUrl(trimmed);
    if (libUrl) return libUrl;
    const localUrl = pluginMediaUrl(trimmed);
    if (localUrl) return localUrl;
  }
  return undefined;
};

export const extractFirstPlayableMediaTag = (
  content: string,
): string | undefined => {
  if (!content || !content.includes("@@media:")) return undefined;
  const regex = /@@media:([^@]+)@@/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    const raw = match[1]?.trim();
    if (!raw) continue;
    if (libraryMediaUrl(raw) || pluginMediaUrl(raw)) {
      return raw;
    }
  }
  return undefined;
};

const VideoReadOutputSection = ({
  cardId,
  audioTarget,
  mediaSrc,
  combinedOutput,
  timeline,
  outputLabel,
  seekHint,
}: {
  cardId: string;
  audioTarget: boolean;
  mediaSrc?: string;
  combinedOutput: string;
  timeline: { hasTimestamps: boolean; rows: VideoTimelineRow[] } | null;
  outputLabel: string;
  seekHint: string;
}): React.JSX.Element => {
  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);

  const seekTo = (seconds: number): void => {
    const el = mediaRef.current;
    if (!el) return;
    try {
      el.currentTime = seconds;
      void el.play().catch(() => {});
    } catch {
      // ignore playback restrictions
    }
  };

  return (
    <>
      {mediaSrc ? (
        <div className="native-video-player-wrap">
          {audioTarget ? (
            <audio
              ref={(el) => {
                mediaRef.current = el;
              }}
              className="native-audio-player"
              controls
              preload="metadata"
              src={mediaSrc}
            />
          ) : (
            <video
              ref={(el) => {
                mediaRef.current = el;
              }}
              className="native-video-player"
              controls
              playsInline
              preload="metadata"
              src={mediaSrc}
            />
          )}
        </div>
      ) : null}
      {combinedOutput ? (
        <section className="tool-call-section">
          <span className="tool-call-section-label">{outputLabel}</span>
          {timeline?.hasTimestamps ? (
            <ul className="native-video-timeline">
              {timeline.rows.map((row, idx) => {
                const seekSeconds =
                  mediaSrc && row.timestamp
                    ? parseTimestampToSeconds(row.timestamp)
                    : null;
                return (
                  <li
                    key={`${cardId}-ts-${idx}`}
                    className="native-video-timeline-row"
                  >
                    {row.timestamp ? (
                      seekSeconds !== null ? (
                        <button
                          type="button"
                          className="native-video-ts-badge native-video-ts-badge--seek"
                          onClick={() => seekTo(seekSeconds)}
                          title={seekHint}
                        >
                          {row.timestamp}
                        </button>
                      ) : (
                        <span className="native-video-ts-badge">
                          {row.timestamp}
                        </span>
                      )
                    ) : null}
                    <span className="native-video-timeline-text">
                      {row.text}
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <pre className="tool-call-section-pre">{combinedOutput}</pre>
          )}
        </section>
      ) : null}
    </>
  );
};

const renderSummaryChipIcon = (kind: NativeToolKind): React.JSX.Element => {
  const props = {
    size: 11,
    className: "native-tool-summary-chip-icon",
    "aria-hidden": true as const,
  };
  switch (kind) {
    case "web_search":
      return <Globe {...props} />;
    case "code_interpreter":
      return <SquareTerminal {...props} />;
    case "image_generation":
      return <ImageIcon {...props} />;
    case "file_search":
      return <FileSearch {...props} />;
    case "video_read":
      return <Film {...props} />;
    case "tool_search":
      return <Sparkles {...props} />;
    case "mcp_call":
      return <Server {...props} />;
    case "mcp_list_tools":
      return <ListTree {...props} />;
    default:
      return <Wrench {...props} />;
  }
};

const renderWebSearchActionIcon = (
  action?: NativeToolCardViewModel["webSearchAction"],
): React.JSX.Element => {
  const props = {
    size: 10,
    className: "tool-call-tool-name-icon",
    "aria-hidden": true as const,
  };
  switch (action) {
    case "search":
      return <Search {...props} />;
    case "find_in_page":
      return <FileSearch {...props} />;
    default:
      return <Globe {...props} />;
  }
};

const renderUnknownNativeIcon = (
  rawType: string,
  action?: string,
): React.JSX.Element => {
  const props = {
    size: 10,
    className: "tool-call-tool-name-icon",
    "aria-hidden": true as const,
  };
  if (rawType === "mcp_approval_request") {
    return <ShieldAlert {...props} />;
  }
  if (rawType === "computer_call") {
    const normalized = (action || "").toLowerCase();
    if (
      normalized === "click" ||
      normalized === "double_click" ||
      normalized === "move" ||
      normalized === "drag"
    ) {
      return <MousePointer2 {...props} />;
    }
    if (normalized === "type" || normalized === "keypress") {
      return <Keyboard {...props} />;
    }
    if (normalized === "scroll") {
      return <Move {...props} />;
    }
    return <Monitor {...props} />;
  }
  return <Wrench {...props} />;
};

const getFaviconUrl = (rawUrl: string): string | null => {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return `https://www.google.com/s2/favicons?sz=32&domain=${encodeURIComponent(parsed.hostname)}`;
  } catch {
    return null;
  }
};

const SourceFavicon = ({ url }: { url: string }): React.JSX.Element => {
  const [failed, setFailed] = useState(false);
  const src = getFaviconUrl(url);
  if (!src || failed) {
    return <Globe size={11} aria-hidden="true" />;
  }
  return (
    <img
      src={src}
      alt=""
      width={12}
      height={12}
      className="tool-call-websearch-favicon"
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
};

export const NativeToolActivityGroup = ({
  activities,
  citations,
  isStreaming = false,
  messageStatus,
  defaultOpen = true,
  fallbackMediaSource,
}: NativeToolActivityGroupProps): React.JSX.Element | null => {
  const { t } = useI18n();
  const isMinimal = useToolCardStyle() === "minimal";
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const isOpen = userOpen ?? defaultOpen;

  const viewModel = useMemo(
    () =>
      buildNativeToolActivityGroupViewModel({
        activities,
        citations,
        isStreaming,
        messageStatus,
      }),
    [activities, citations, isStreaming, messageStatus],
  );

  const imageGenActivities = useMemo(
    () =>
      viewModel.activities.filter((item) => item.kind === "image_generation"),
    [viewModel.activities],
  );
  const toolActivities = useMemo(
    () =>
      viewModel.activities.filter((item) => item.kind !== "image_generation"),
    [viewModel.activities],
  );
  const toolKindCounts = useMemo(
    () => viewModel.kindCounts.filter((kc) => kc.kind !== "image_generation"),
    [viewModel.kindCounts],
  );
  const toolIsRunning = useMemo(
    () => toolActivities.some((item) => item.status === "in_progress"),
    [toolActivities],
  );
  const toolHasError = useMemo(
    () => toolActivities.some((item) => item.status === "failed"),
    [toolActivities],
  );
  const toolTotalCount = toolActivities.length;
  const hasToolGroup = toolTotalCount > 0 || viewModel.citations.length > 0;

  const wantBody = isOpen || toolIsRunning;
  const [bodyMounted, setBodyMounted] = useState(wantBody);

  useEffect(() => {
    if (wantBody) {
      setBodyMounted(true);
      return;
    }
    if (!bodyMounted) {
      return;
    }
    const timer = window.setTimeout(() => setBodyMounted(false), COLLAPSE_MS);
    return () => window.clearTimeout(timer);
  }, [wantBody, bodyMounted]);

  if (!viewModel.hasContent) {
    return null;
  }

  const showShimmer = Boolean(isStreaming) && toolIsRunning;
  const headerTitle = showShimmer
    ? t("nativeTools.group.running", {
        defaultValue: "Running native tools...",
      })
    : toolTotalCount > 0
      ? formatCountTemplate(
          t("nativeTools.group.title", {
            defaultValue: "Native Tools ({count})",
            values: { count: toolTotalCount },
          }),
          toolTotalCount,
        )
      : formatCountTemplate(
          t("nativeTools.group.citations", {
            defaultValue: "Sources & Citations ({count})",
            values: { count: viewModel.citationCount },
          }),
          viewModel.citationCount,
        );

  const handleOpenUrl = (
    event: React.MouseEvent<HTMLElement>,
    url: string,
  ): void => {
    if (!isSafeHttpUrl(url)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.metaKey || event.ctrlKey) {
      openInSystemBrowser(url);
      return;
    }
    openLinkOpenMenu(event.clientX, event.clientY, url, {
      inApp: t("markdown.link.openInApp", {
        defaultValue: "Open in built-in browser",
      }),
      external: t("markdown.link.openExternal", {
        defaultValue: "Open in system browser",
      }),
    });
  };

  const renderIncompleteBadge = (card: NativeToolCardViewModel): React.JSX.Element | null =>
    card.status === "incomplete" ? (
      <span className="native-tool-meta-incomplete">
        <AlertTriangle size={10} aria-hidden="true" />
        <span>
          {t("nativeTools.status.incomplete", { defaultValue: "Incomplete" })}
        </span>
      </span>
    ) : null;

  const renderErrorBlock = (error?: string): React.JSX.Element | null =>
    error ? (
      <div className="tool-call-error">
        <AlertCircle size={12} aria-hidden="true" />
        <span>{error}</span>
      </div>
    ) : null;

  const renderCard = (card: NativeToolCardViewModel): React.JSX.Element => {
    const nodeStatus = mapStatusToNodeStatus(card.status);
    const incompleteMeta = renderIncompleteBadge(card);

    switch (card.kind) {
      case "web_search": {
        const isPageAction =
          card.webSearchAction === "open_page" ||
          card.webSearchAction === "find_in_page";
        const badgeName =
          isPageAction && card.webSearchActionLabelKey
            ? t(card.webSearchActionLabelKey, {
                defaultValue: card.webSearchAction ?? "Search",
              })
            : t(card.kindLabelKey, { defaultValue: "Web Search" });
        const badgeIcon = renderWebSearchActionIcon(card.webSearchAction);
        const displayNode =
          isPageAction && card.targetUrl && card.summaryText ? (
            <span className="native-tool-display-with-icon">
              <SourceFavicon url={card.targetUrl} />
              <span>{card.summaryText}</span>
            </span>
          ) : (
            card.summaryText || undefined
          );
        const meta = (
          <>
            {card.queries.length > 1 ? (
              <span className="native-tool-meta-pill">
                +{card.queries.length - 1}
              </span>
            ) : null}
            {card.sources.length > 0 ? (
              <span className="tool-call-websearch-count tool-call-websearch-count-active">
                {card.sources.length}
              </span>
            ) : null}
            {incompleteMeta}
          </>
        );
        return (
          <div
            key={card.id}
            className="native-tool-node-wrap"
            data-native-tool-kind={card.kind}
            data-native-tool-status={card.status}
          >
            <ToolCallNode
              toolName="websearch-websearch-search"
              category="web"
              badgeIcon={badgeIcon}
              badgeName={badgeName}
              displayName={displayNode}
              displayNameTitle={card.targetUrl || card.summaryText || undefined}
              meta={meta}
              status={nodeStatus}
              defaultOpen={
                card.status === "in_progress" || card.status === "failed"
              }
              className="tool-call-websearch"
            >
              <div className="tool-call-body tool-call-websearch-body">
                {card.queries.length > 0 || card.pattern || card.targetUrl ? (
                  <div className="tool-call-websearch-params">
                    {card.queries.map((query) => (
                      <div key={query} className="tool-call-websearch-param-item">
                        <Search size={11} aria-hidden="true" />
                        <span className="tool-call-websearch-param-label">
                          {t("nativeTools.label.query", { defaultValue: "Query" })}
                        </span>
                        <code className="tool-call-websearch-param-value">
                          {query}
                        </code>
                      </div>
                    ))}
                    {card.pattern ? (
                      <div className="tool-call-websearch-param-item">
                        <Search size={11} aria-hidden="true" />
                        <span className="tool-call-websearch-param-label">
                          {t("nativeTools.label.pattern", {
                            defaultValue: "Pattern",
                          })}
                        </span>
                        <code className="tool-call-websearch-param-value">
                          {card.pattern}
                        </code>
                      </div>
                    ) : null}
                    {card.targetUrl ? (
                      <div className="tool-call-websearch-param-item">
                        <Link2 size={11} aria-hidden="true" />
                        <span className="tool-call-websearch-param-label">
                          {t("nativeTools.label.targetUrl", {
                            defaultValue: "URL",
                          })}
                        </span>
                        <a
                          href={card.targetUrl}
                          className="tool-call-websearch-page-link native-tool-inline-link"
                          rel="noreferrer noopener"
                          onClick={(event) =>
                            handleOpenUrl(event, card.targetUrl!)
                          }
                        >
                          <span>{card.targetUrl}</span>
                          <ExternalLink size={10} aria-hidden="true" />
                        </a>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {renderErrorBlock(card.error)}

                {card.sources.length > 0 ? (
                  <div className="tool-call-websearch-results">
                    {card.sources.map((source, index) => (
                      <article
                        key={`${source.url}-${index}`}
                        className="tool-call-websearch-result"
                      >
                        <div className="tool-call-websearch-result-head">
                          <span
                            className="tool-call-websearch-result-index"
                            aria-hidden="true"
                          >
                            {index + 1}
                          </span>
                          <a
                            href={source.url}
                            className="tool-call-websearch-result-title native-tool-source-title-link"
                            rel="noreferrer noopener"
                            onClick={(event) => handleOpenUrl(event, source.url)}
                            title={source.url}
                          >
                            <span className="tool-call-websearch-result-title-text">
                              {source.title}
                            </span>
                          </a>
                          <button
                            type="button"
                            className="tool-call-websearch-external"
                            onClick={() => openInSystemBrowser(source.url)}
                            title={t("toolCall.websearch.openExternal", {
                              defaultValue: "Open in system browser",
                            })}
                            aria-label={t("toolCall.websearch.openExternal", {
                              defaultValue: "Open in system browser",
                            })}
                          >
                            <ExternalLink size={11} aria-hidden="true" />
                          </button>
                        </div>
                        {source.domain ? (
                          <div className="tool-call-websearch-result-url">
                            <SourceFavicon url={source.url} />
                            <span>{source.domain}</span>
                          </div>
                        ) : null}
                        {source.snippet ? (
                          <p className="tool-call-websearch-result-snippet">
                            {source.snippet}
                          </p>
                        ) : null}
                      </article>
                    ))}
                  </div>
                ) : card.status === "in_progress" ? (
                  <div className="tool-call-websearch-pending tool-call-websearch-pending-running">
                    <Loader2
                      className="tool-call-icon-spinning"
                      size={14}
                      aria-hidden="true"
                    />
                    <span>
                      {t("toolCall.websearch.searching", {
                        defaultValue: "Searching...",
                      })}
                    </span>
                  </div>
                ) : null}
              </div>
            </ToolCallNode>
          </div>
        );
      }

      case "code_interpreter": {
        const codeSnippet = truncateInline(firstNonEmptyLine(card.code));
        const displayNode = codeSnippet ? (
          <span className="native-tool-display-with-icon">
            {getFileTypeIcon("main.py", false, false, {
              size: 12,
              "aria-hidden": true,
            })}
            <span>{codeSnippet}</span>
          </span>
        ) : (
          card.containerId || undefined
        );
        const textCount = card.logOutputs.length + card.textOutputs.length;
        const meta = (
          <>
            {card.containerId ? (
              <span className="native-tool-meta-pill native-tool-activity-mono">
                {card.containerId}
              </span>
            ) : null}
            {textCount > 0 ? (
              <span className="native-tool-meta-pill">
                <Terminal size={10} aria-hidden="true" />
                <span>{textCount}</span>
              </span>
            ) : null}
            {card.imageOutputs.length > 0 ? (
              <span className="native-tool-meta-pill">
                <ImageIcon size={10} aria-hidden="true" />
                <span>{card.imageOutputs.length}</span>
              </span>
            ) : null}
            {card.fileOutputs.length > 0 ? (
              <span className="native-tool-meta-pill">
                <FileText size={10} aria-hidden="true" />
                <span>{card.fileOutputs.length}</span>
              </span>
            ) : null}
            {incompleteMeta}
          </>
        );
        return (
          <div
            key={card.id}
            className="native-tool-node-wrap"
            data-native-tool-kind={card.kind}
            data-native-tool-status={card.status}
          >
            <ToolCallNode
              toolName="bash-terminal-execute"
              category="terminal"
              badgeIcon={
                <SquareTerminal
                  size={10}
                  className="tool-call-tool-name-icon"
                  aria-hidden="true"
                />
              }
              badgeName={t(card.kindLabelKey, {
                defaultValue: "Code Interpreter",
              })}
              displayName={displayNode}
              displayNameTitle={card.code || card.containerId || undefined}
              meta={meta}
              status={nodeStatus}
              defaultOpen={
                card.imageOutputs.length > 0 ||
                card.status === "in_progress" ||
                card.status === "failed"
              }
            >
              <div className="tool-call-body">
                {renderErrorBlock(card.error)}
                {card.code ? (
                  <CodeHighlightView
                    code={card.code}
                    language="python"
                    filePath="main.py"
                    maxHeight={260}
                  />
                ) : null}
                {card.logOutputs.length > 0 ? (
                  <section className="tool-call-section">
                    <span className="tool-call-section-label">
                      {t("nativeTools.label.logs", { defaultValue: "Logs" })}
                    </span>
                    <pre className="tool-call-section-pre">
                      {card.logOutputs.join("\n")}
                    </pre>
                  </section>
                ) : null}
                {card.textOutputs.length > 0 ? (
                  <section className="tool-call-section">
                    <span className="tool-call-section-label">
                      {t("nativeTools.label.output", { defaultValue: "Output" })}
                    </span>
                    <pre className="tool-call-section-pre">
                      {card.textOutputs.join("\n")}
                    </pre>
                  </section>
                ) : null}
                {card.imageOutputs.length > 0 ? (
                  <NativeToolImageGallery
                    images={card.imageOutputs}
                    status={card.status}
                    compact
                  />
                ) : null}
              </div>
            </ToolCallNode>
          </div>
        );
      }

      case "file_search": {
        const meta = (
          <>
            {card.queries.length > 1 ? (
              <span className="native-tool-meta-pill">
                +{card.queries.length - 1}
              </span>
            ) : null}
            {card.fileOutputs.length > 0 ? (
              <span className="native-tool-meta-pill">
                <FileText size={10} aria-hidden="true" />
                <span>{card.fileOutputs.length}</span>
              </span>
            ) : null}
            {incompleteMeta}
          </>
        );
        return (
          <div
            key={card.id}
            className="native-tool-node-wrap"
            data-native-tool-kind={card.kind}
            data-native-tool-status={card.status}
          >
            <ToolCallNode
              toolName="grep-search"
              category="search"
              badgeIcon={
                <FileSearch
                  size={10}
                  className="tool-call-tool-name-icon"
                  aria-hidden="true"
                />
              }
              badgeName={t(card.kindLabelKey, { defaultValue: "File Search" })}
              displayName={card.summaryText || undefined}
              displayNameTitle={card.summaryText || undefined}
              meta={meta}
              status={nodeStatus}
              defaultOpen={
                card.status === "in_progress" || card.status === "failed"
              }
            >
              <div className="tool-call-body">
                {renderErrorBlock(card.error)}
                {card.queries.length > 0 ? (
                  <div className="tool-call-websearch-params">
                    {card.queries.map((query) => (
                      <div key={query} className="tool-call-websearch-param-item">
                        <Search size={11} aria-hidden="true" />
                        <span className="tool-call-websearch-param-label">
                          {t("nativeTools.label.query", { defaultValue: "Query" })}
                        </span>
                        <code className="tool-call-websearch-param-value">
                          {query}
                        </code>
                      </div>
                    ))}
                  </div>
                ) : null}
                {card.fileOutputs.length > 0 ? (
                  <section className="tool-call-section">
                    <span className="tool-call-section-label">
                      {t("nativeTools.label.results", {
                        defaultValue: "Results",
                      })}
                    </span>
                    <ul className="native-tool-activity-file-list">
                      {card.fileOutputs.map((file, idx) => (
                        <li
                          key={`${card.id}-file-${idx}`}
                          className="native-tool-activity-file-item"
                        >
                          <div className="native-tool-activity-file-head">
                            {getFileTypeIcon(
                              file.filename || "file.txt",
                              false,
                              false,
                              { size: 13, "aria-hidden": true },
                            )}
                            <span className="native-tool-activity-file-name">
                              {file.filename || file.fileId || "File"}
                            </span>
                            {file.filename && file.fileId ? (
                              <span className="native-tool-meta-pill native-tool-activity-mono">
                                {file.fileId}
                              </span>
                            ) : null}
                          </div>
                          {file.text ? (
                            <p className="native-tool-activity-file-snippet">
                              {file.text}
                            </p>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </section>
                ) : null}
                {card.textOutputs.length > 0 ? (
                  <section className="tool-call-section">
                    <pre className="tool-call-section-pre">
                      {card.textOutputs.join("\n")}
                    </pre>
                  </section>
                ) : null}
              </div>
            </ToolCallNode>
          </div>
        );
      }

      case "video_read": {
        const displayName =
          card.queries[0] || card.targetLabel || card.summaryText || undefined;
        const audioTarget =
          isAudioTarget(card.targetLabel) || isAudioTarget(fallbackMediaSource);
        const MediaIcon = audioTarget ? Volume2 : Film;
        const combinedOutput = [...card.textOutputs, ...card.logOutputs].join(
          "\n",
        );
        const timeline = combinedOutput
          ? parseVideoTimelineLines(combinedOutput)
          : null;
        const mediaSrc = resolvePlayableMediaSrc(
          card.targetUrl,
          card.targetLabel,
          fallbackMediaSource,
        );
        const meta = (
          <>
            {card.targetLabel ? (
              <span className="native-tool-meta-pill">
                <MediaIcon size={10} aria-hidden="true" />
                <span>
                  {audioTarget
                    ? t("nativeTools.videoRead.mediaAudio", {
                        defaultValue: "Audio",
                      })
                    : t("nativeTools.videoRead.mediaVideo", {
                        defaultValue: "Video",
                      })}
                </span>
              </span>
            ) : null}
            {card.action ? (
              <span className="native-tool-meta-pill native-tool-activity-mono">
                {card.action}
              </span>
            ) : null}
            {card.targetLabel && card.queries[0] ? (
              <span className="native-tool-meta-pill">{card.targetLabel}</span>
            ) : null}
            {incompleteMeta}
          </>
        );
        return (
          <div
            key={card.id}
            className="native-tool-node-wrap"
            data-native-tool-kind={card.kind}
            data-native-tool-status={card.status}
          >
            <ToolCallNode
              toolName="native-video-read"
              category="lens"
              badgeIcon={
                <MediaIcon
                  size={10}
                  className="tool-call-tool-name-icon"
                  aria-hidden="true"
                />
              }
              badgeName={t(card.kindLabelKey, { defaultValue: "Video Read" })}
              displayName={displayName}
              displayNameTitle={displayName}
              meta={meta}
              status={nodeStatus}
              defaultOpen={
                card.status === "in_progress" || card.status === "failed"
              }
            >
              <div className="tool-call-body">
                {renderErrorBlock(card.error)}
                {card.queries.length > 0 || card.targetLabel ? (
                  <div className="tool-call-websearch-params">
                    {card.queries.map((query) => (
                      <div key={query} className="tool-call-websearch-param-item">
                        <Search size={11} aria-hidden="true" />
                        <span className="tool-call-websearch-param-label">
                          {t("nativeTools.label.query", { defaultValue: "Query" })}
                        </span>
                        <code className="tool-call-websearch-param-value">
                          {query}
                        </code>
                      </div>
                    ))}
                    {card.targetUrl ? (
                      <a
                        href={card.targetUrl}
                        className="tool-call-websearch-page-link native-tool-inline-link"
                        rel="noreferrer noopener"
                        onClick={(event) => handleOpenUrl(event, card.targetUrl!)}
                      >
                        <MediaIcon size={11} aria-hidden="true" />
                        <span>{card.targetUrl}</span>
                        <ExternalLink size={10} aria-hidden="true" />
                      </a>
                    ) : card.targetLabel ? (
                      <span className="native-tool-meta-pill">
                        <MediaIcon size={10} aria-hidden="true" />
                        <span>{card.targetLabel}</span>
                      </span>
                    ) : null}
                  </div>
                ) : null}
                {mediaSrc || combinedOutput ? (
                  <VideoReadOutputSection
                    cardId={card.id}
                    audioTarget={audioTarget}
                    mediaSrc={mediaSrc}
                    combinedOutput={combinedOutput}
                    timeline={timeline}
                    outputLabel={t("nativeTools.label.output", {
                      defaultValue: "Output",
                    })}
                    seekHint={t("nativeTools.videoRead.seekHint", {
                      defaultValue: "Jump to this timestamp",
                    })}
                  />
                ) : null}
                {card.imageOutputs.length > 0 ? (
                  <NativeToolImageGallery
                    images={card.imageOutputs}
                    status={card.status}
                    compact
                  />
                ) : null}
              </div>
            </ToolCallNode>
          </div>
        );
      }

      case "mcp_call":
      case "mcp_list_tools": {
        const parsedArgs = tryParseJson(card.formattedArguments);
        const badgeName =
          card.serverLabel ||
          t(card.kindLabelKey, {
            defaultValue:
              card.kind === "mcp_list_tools" ? "MCP Tools" : "MCP Call",
          });
        const displayName =
          card.kind === "mcp_call"
            ? card.toolName || card.summaryText || undefined
            : card.summaryText || undefined;
        const meta = (
          <>
            {card.kind === "mcp_list_tools" && card.tools.length > 0 ? (
              <span className="native-tool-meta-pill">
                <Wrench size={10} aria-hidden="true" />
                <span>{card.tools.length}</span>
              </span>
            ) : null}
            {incompleteMeta}
          </>
        );
        return (
          <div
            key={card.id}
            className="native-tool-node-wrap"
            data-native-tool-kind={card.kind}
            data-native-tool-status={card.status}
          >
            <ToolCallNode
              toolName={
                card.kind === "mcp_list_tools"
                  ? "native-mcp-list-tools"
                  : card.toolName || "mcp-call"
              }
              category={card.kind === "mcp_list_tools" ? "outline" : "generic"}
              badgeIcon={
                card.kind === "mcp_list_tools" ? (
                  <ListTree
                    size={10}
                    className="tool-call-tool-name-icon"
                    aria-hidden="true"
                  />
                ) : (
                  <Server
                    size={10}
                    className="tool-call-tool-name-icon"
                    aria-hidden="true"
                  />
                )
              }
              badgeName={badgeName}
              displayName={displayName}
              meta={meta}
              status={nodeStatus}
              defaultOpen={card.status === "failed"}
            >
              <div className="tool-call-body">
                {renderErrorBlock(card.error)}
                {card.formattedArguments ? (
                  <section className="tool-call-section">
                    <span className="tool-call-section-label">
                      {t("nativeTools.label.arguments", {
                        defaultValue: "Arguments",
                      })}
                    </span>
                    {parsedArgs.ok ? (
                      <JsonTreeView
                        data={parsedArgs.data}
                        defaultExpandDepth={2}
                      />
                    ) : (
                      <pre className="tool-call-section-pre">
                        {card.formattedArguments}
                      </pre>
                    )}
                  </section>
                ) : null}
                {card.textOutputs.length > 0 ? (
                  <section className="tool-call-section">
                    <span className="tool-call-section-label">
                      {t("nativeTools.label.output", { defaultValue: "Output" })}
                    </span>
                    <pre className="tool-call-section-pre">
                      {card.textOutputs.join("\n")}
                    </pre>
                  </section>
                ) : null}
                {card.tools.length > 0 ? (
                  <section className="tool-call-section">
                    <span className="tool-call-section-label">
                      {t("nativeTools.label.tools", {
                        defaultValue: "Discovered Tools",
                      })}
                    </span>
                    <ul className="native-tool-activity-tools-list">
                      {card.tools.map((tool) => (
                        <li
                          key={tool.name}
                          className="native-tool-activity-tool-item"
                        >
                          <span className="native-tool-activity-mono">
                            {tool.name}
                          </span>
                          {tool.description ? (
                            <span className="native-tool-activity-tool-desc">
                              {tool.description}
                            </span>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </section>
                ) : null}
              </div>
            </ToolCallNode>
          </div>
        );
      }

      default: {
        if (card.kind === "tool_search") {
          const displayName = card.queries[0] || card.summaryText || undefined;
          const meta = (
            <>
              <span className="native-tool-origin-pill">
                {t("nativeTools.toolSearch.originBadge", {
                  defaultValue: "Model Native",
                })}
              </span>
              {card.tools.length > 0 ? (
                <span className="native-tool-meta-pill">
                  {formatCountTemplate(
                    t("nativeTools.count.tools", {
                      defaultValue: "{count} tools",
                    }),
                    card.tools.length,
                  )}
                </span>
              ) : null}
              {incompleteMeta}
            </>
          );
          return (
            <div
              key={card.id}
              className="native-tool-node-wrap native-tool-node-wrap--tool-search"
              data-native-tool-kind={card.kind}
              data-native-tool-status={card.status}
            >
              <ToolCallNode
                toolName="native-tool-search"
                category="search"
                className="native-tool-card--tool-search"
                badgeIcon={
                  <Sparkles
                    size={10}
                    className="tool-call-tool-name-icon"
                    aria-hidden="true"
                  />
                }
                badgeName={t(card.kindLabelKey, {
                  defaultValue: "Native Tool Search",
                })}
                displayName={displayName}
                displayNameTitle={displayName}
                meta={meta}
                status={nodeStatus}
                defaultOpen={card.status === "failed"}
              >
                <div className="tool-call-body">
                  {renderErrorBlock(card.error)}
                  {card.queries.length > 0 ? (
                    <div className="tool-call-websearch-params">
                      {card.queries.map((query) => (
                        <div key={query} className="tool-call-websearch-param-item">
                          <Search size={11} aria-hidden="true" />
                          <span className="tool-call-websearch-param-label">
                            {t("nativeTools.label.query", {
                              defaultValue: "Query",
                            })}
                          </span>
                          <code className="tool-call-websearch-param-value">
                            {query}
                          </code>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {card.tools.length > 0 ? (
                    <section className="tool-call-section">
                      <span className="tool-call-section-label">
                        {t("nativeTools.label.tools", {
                          defaultValue: "Discovered Tools",
                        })}
                      </span>
                      <ul className="native-tool-activity-tools-list">
                        {card.tools.map((tool) => (
                          <li
                            key={tool.name}
                            className="native-tool-activity-tool-item"
                          >
                            <span className="native-tool-activity-mono">
                              {tool.name}
                            </span>
                            {tool.description ? (
                              <span className="native-tool-activity-tool-desc">
                                {tool.description}
                              </span>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    </section>
                  ) : null}
                </div>
              </ToolCallNode>
            </div>
          );
        }
        const parsedArgs = tryParseJson(card.formattedArguments);
        const parsedRaw = tryParseJson(card.formattedRawFallback);
        const unknownDisplay =
          [card.action, card.toolName, card.serverLabel]
            .filter(Boolean)
            .join(" · ") || undefined;
        return (
          <div
            key={card.id}
            className="native-tool-node-wrap"
            data-native-tool-kind={card.kind}
            data-native-tool-status={card.status}
          >
            <ToolCallNode
              toolName={card.rawType}
              category="generic"
              badgeIcon={renderUnknownNativeIcon(card.rawType, card.action)}
              badgeName={card.rawType}
              displayName={unknownDisplay}
              meta={incompleteMeta}
              status={nodeStatus}
              defaultOpen={card.status === "failed"}
            >
              <div className="tool-call-body">
                {renderErrorBlock(card.error)}
                {card.formattedArguments ? (
                  <section className="tool-call-section">
                    <span className="tool-call-section-label">
                      {t("nativeTools.label.arguments", {
                        defaultValue: "Arguments",
                      })}
                    </span>
                    {parsedArgs.ok ? (
                      <JsonTreeView
                        data={parsedArgs.data}
                        defaultExpandDepth={2}
                      />
                    ) : (
                      <pre className="tool-call-section-pre">
                        {card.formattedArguments}
                      </pre>
                    )}
                  </section>
                ) : null}
                {card.formattedRawFallback ? (
                  <section className="tool-call-section">
                    <span className="tool-call-section-label">
                      {t("nativeTools.label.rawItem", {
                        defaultValue: "Raw Payload",
                      })}
                    </span>
                    {parsedRaw.ok ? (
                      <JsonTreeView
                        data={parsedRaw.data}
                        defaultExpandDepth={2}
                      />
                    ) : (
                      <pre className="tool-call-section-pre">
                        {card.formattedRawFallback}
                      </pre>
                    )}
                  </section>
                ) : null}
              </div>
            </ToolCallNode>
          </div>
        );
      }
    }
  };

  const renderImageGenSection = (): React.JSX.Element | null => {
    if (imageGenActivities.length === 0) {
      return null;
    }

    const completedImages = imageGenActivities
      .filter((card) => card.status === "completed" && card.imageOutputs.length > 0)
      .flatMap((card) => card.imageOutputs);
    const otherImageCards = imageGenActivities.filter(
      (card) => !(card.status === "completed" && card.imageOutputs.length > 0),
    );

    return (
      <div className="native-imagegen-section">
        {completedImages.length > 0 ? (
          <NativeToolImageGallery images={completedImages} status="completed" />
        ) : null}
        {otherImageCards.map((card) => {
          if (card.status === "in_progress") {
            if (card.imageOutputs.length > 0) {
              return (
                <NativeToolImageGallery
                  key={card.id}
                  images={card.imageOutputs}
                  status="in_progress"
                  streamingBadge={t("nativeTools.imageGen.streamingBadge", {
                    defaultValue: "Generating...",
                  })}
                />
              );
            }
            return (
              <div
                key={card.id}
                className="native-imagegen-stage"
                data-native-tool-kind="image_generation"
                data-native-tool-status="in_progress"
              >
                <div className="native-imagegen-placeholder-canvas">
                  <div className="native-imagegen-placeholder-orb">
                    <Sparkles size={18} aria-hidden="true" />
                  </div>
                  <span
                    className={`native-imagegen-placeholder-label${isStreaming ? " native-tool-activity-title--shimmer" : ""}`}
                  >
                    {t("nativeTools.imageGen.generating", {
                      defaultValue: "Generating image...",
                    })}
                  </span>
                </div>
              </div>
            );
          }

          const isFailed = card.status === "failed";
          const StatusIcon = isFailed ? AlertCircle : AlertTriangle;
          const statusTitle = isFailed
            ? t("nativeTools.imageGen.failed", {
                defaultValue: "Image generation failed",
              })
            : t("nativeTools.imageGen.incomplete", {
                defaultValue: "Image generation incomplete",
              });

          return (
            <div
              key={card.id}
              className="native-imagegen-status-wrap"
              data-native-tool-kind="image_generation"
              data-native-tool-status={card.status}
            >
              <div
                className={`native-imagegen-status-card native-imagegen-status-card--${isFailed ? "failed" : "incomplete"}`}
                role={isFailed ? "alert" : "status"}
              >
                <span className="native-imagegen-status-icon">
                  <StatusIcon size={16} aria-hidden="true" />
                </span>
                <div className="native-imagegen-status-body">
                  <div className="native-imagegen-status-title">
                    {statusTitle}
                  </div>
                  {card.error ? (
                    <div className="native-imagegen-status-detail">
                      {card.error}
                    </div>
                  ) : null}
                </div>
              </div>
              {card.imageOutputs.length > 0 ? (
                <NativeToolImageGallery
                  images={card.imageOutputs}
                  status={card.status}
                  compact
                />
              ) : null}
            </div>
          );
        })}
      </div>
    );
  };

  const imageGenSection = renderImageGenSection();

  if (!hasToolGroup && imageGenSection) {
    return (
      <div
        className={`native-tool-activity native-tool-activity--image-only${isMinimal ? " native-tool-activity--minimal" : ""}`}
        data-native-tool-activity-group="true"
        data-native-tool-running={viewModel.isRunning ? "true" : "false"}
      >
        {imageGenSection}
      </div>
    );
  }

  const allWebSearch =
    toolActivities.length > 0 &&
    toolActivities.every((item) => item.kind === "web_search");
  const HeaderIcon =
    allWebSearch ||
    (toolActivities.length === 0 && viewModel.citations.length > 0)
      ? Globe
      : Layers;

  const toolGroupNode = (
    <div
      className={`tcg native-tool-activity${toolHasError ? " tcg--has-error native-tool-activity--has-error" : ""}${isMinimal ? " native-tool-activity--minimal" : ""}`}
      {...(imageGenSection
        ? {}
        : {
            "data-native-tool-activity-group": "true",
            "data-native-tool-running": viewModel.isRunning ? "true" : "false",
          })}
    >
      <button
        type="button"
        className={`tcg-toggle native-tool-activity-toggle${!isOpen ? " is-collapsed" : ""}`}
        onClick={() => setUserOpen((prev) => !(prev ?? defaultOpen))}
        aria-expanded={isOpen}
      >
        <HeaderIcon
          size={13}
          className="native-tool-activity-header-icon"
          aria-hidden="true"
        />
        <span
          className={`tcg-label native-tool-activity-title${showShimmer ? " native-tool-activity-title--shimmer" : ""}`}
        >
          {headerTitle}
        </span>
        {toolKindCounts.length > 0 && !isMinimal ? (
          <span className="native-tool-activity-summary-chips">
            {toolKindCounts.map((kc) => (
              <span
                key={kc.kind}
                className="native-tool-activity-summary-chip"
              >
                {renderSummaryChipIcon(kc.kind)}
                <span>
                  {t(kc.labelKey, { defaultValue: kc.kind })}
                  {kc.count > 1 ? ` ×${kc.count}` : ""}
                </span>
              </span>
            ))}
          </span>
        ) : null}
        {toolHasError ? (
          <CircleAlert
            size={12}
            className="tcg-status-icon tcg-alert native-tool-activity-alert"
            aria-hidden="true"
          />
        ) : null}
        <ChevronRight
          size={12}
          className={`tcg-chevron native-tool-activity-chevron${isOpen ? " tcg-chevron--open native-tool-activity-chevron--open" : ""}`}
          aria-hidden="true"
        />
      </button>

      <div className={`tcg-collapse${isOpen ? " is-open" : ""}`}>
        <div className="tcg-list native-tool-activity-list">
          {bodyMounted || isOpen ? (
            <>
              {toolActivities.map(renderCard)}

              {viewModel.citations.length > 0 ? (
                <div
                  className="native-tool-citations-bar"
                  data-native-tool-citations="true"
                >
                  <span className="native-tool-citations-bar-label">
                    {formatCountTemplate(
                      t("nativeTools.group.citations", {
                        defaultValue: "Sources & Citations ({count})",
                        values: { count: viewModel.citationCount },
                      }),
                      viewModel.citationCount,
                    )}
                  </span>
                  <div className="native-tool-citations-list">
                    {viewModel.citations.map((citation) =>
                      citation.isUrlCitation && citation.safeUrl ? (
                        <a
                          key={citation.id}
                          href={citation.safeUrl}
                          className="native-tool-citation-pill native-tool-citation-pill--url"
                          rel="noreferrer noopener"
                          title={
                            citation.quote
                              ? `${citation.displayTitle}\n${citation.quote}`
                              : citation.safeUrl
                          }
                          onClick={(event) =>
                            handleOpenUrl(event, citation.safeUrl!)
                          }
                        >
                          <SourceFavicon url={citation.safeUrl} />
                          <span className="native-tool-citation-title">
                            {citation.displayTitle}
                          </span>
                          {citation.displayDomain &&
                          citation.displayDomain !== citation.displayTitle ? (
                            <span className="native-tool-citation-domain">
                              {citation.displayDomain}
                            </span>
                          ) : null}
                          <ExternalLink size={10} aria-hidden="true" />
                        </a>
                      ) : (
                        <span
                          key={citation.id}
                          className="native-tool-citation-pill native-tool-citation-pill--file"
                          title={citation.quote || citation.text || undefined}
                        >
                          <FileText size={11} aria-hidden="true" />
                          <span className="native-tool-citation-title">
                            {citation.fileLabel || citation.displayTitle}
                          </span>
                          {citation.quote || citation.text ? (
                            <span className="native-tool-citation-quote">
                              {citation.quote || citation.text}
                            </span>
                          ) : null}
                        </span>
                      ),
                    )}
                  </div>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    </div>
  );

  if (!imageGenSection) {
    return toolGroupNode;
  }

  return (
    <div
      className={`native-tool-activity-stack${isMinimal ? " native-tool-activity--minimal" : ""}`}
      data-native-tool-activity-group="true"
      data-native-tool-running={viewModel.isRunning ? "true" : "false"}
    >
      {toolGroupNode}
      {imageGenSection}
    </div>
  );
};
