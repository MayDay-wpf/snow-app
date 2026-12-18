import { useMemo, type ReactNode } from "react";
import { AlertCircle, CheckCircle2 } from "lucide-react";
import { useI18n } from "../../../../i18n";
import { stripTopicEcho, topicToneClass } from "../../../../utils/swarmPost";
import type { ToolCallInfo } from "../utils/conversationTypes";
import { ToolCallNode } from "./shared/ToolCallNode";
import { localizeToolError } from "./shared/toolErrorDisplay";

type SwarmPublishToolCallProps = {
  toolCall: ToolCallInfo;
};

type ParsedResult =
  | { type: "success"; postId?: number }
  | { type: "error"; message: string }
  | { type: "raw"; text: string }
  | { type: "empty" };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseArgs = (args: string): { content: string; topic: string } => {
  try {
    const parsed: unknown = JSON.parse(args);
    if (!isRecord(parsed)) return { content: "", topic: "" };
    return {
      content: typeof parsed.content === "string" ? parsed.content : "",
      topic: typeof parsed.topic === "string" ? parsed.topic.trim() : "",
    };
  } catch {
    return { content: "", topic: "" };
  }
};

const parseResult = (result: string | undefined): ParsedResult => {
  if (!result) return { type: "empty" };
  try {
    const parsed: unknown = JSON.parse(result);
    if (!isRecord(parsed)) return { type: "raw", text: result };
    if (typeof parsed.error === "string" && parsed.success !== true) {
      return { type: "error", message: parsed.error };
    }
    if (parsed.success === true) {
      return {
        type: "success",
        postId: typeof parsed.postId === "number" ? parsed.postId : undefined,
      };
    }
    return { type: "raw", text: result };
  } catch {
    return { type: "raw", text: result };
  }
};

const truncate = (value: string, max = 56): string =>
  value.length > max ? `${value.slice(0, max)}...` : value;

export const SwarmPublishToolCall = ({
  toolCall,
}: SwarmPublishToolCallProps): React.JSX.Element => {
  const { t } = useI18n();
  const parsedArgs = useMemo(
    () => parseArgs(toolCall.arguments),
    [toolCall.arguments],
  );
  const parsedResult = useMemo(
    () => parseResult(toolCall.result),
    [toolCall.result],
  );

  const content = parsedArgs.content.trim();
  const displayContent = stripTopicEcho(content, parsedArgs.topic);
  const firstLine = displayContent.replace(/\s+/g, " ").trim();
  const displayName = firstLine ? truncate(firstLine) : undefined;
  const effectiveStatus =
    parsedResult.type === "error" ? "error" : toolCall.status;

  const meta =
    parsedArgs.topic || parsedResult.type === "success" ? (
      <>
        {parsedArgs.topic ? (
          <span
            className={`swarm-board-post-topic${topicToneClass(parsedArgs.topic)}`}
          >
            {parsedArgs.topic}
          </span>
        ) : null}
        {parsedResult.type === "success" ? (
          <span className="tool-call-swarm-meta">
            <CheckCircle2 size={10} aria-hidden="true" />
            {t("toolCall.swarm.published")}
          </span>
        ) : null}
      </>
    ) : null;

  let body: ReactNode = null;
  if (parsedResult.type === "error") {
    body = (
      <div className="tool-call-error">
        <AlertCircle size={12} aria-hidden="true" />
        <span>{localizeToolError(t, parsedResult.message)}</span>
      </div>
    );
  } else if (
    displayContent ||
    (parsedResult.type === "success" && parsedResult.postId !== undefined)
  ) {
    body = (
      <>
        {displayContent ? (
          <div className="tool-call-swarm-content">{displayContent}</div>
        ) : null}
        {parsedResult.type === "success" &&
        parsedResult.postId !== undefined ? (
          <div className="tool-call-swarm-detail">
            <CheckCircle2 size={12} aria-hidden="true" />
            <span>
              {t("toolCall.swarm.publishedPost", {
                values: { id: parsedResult.postId },
              })}
            </span>
          </div>
        ) : null}
      </>
    );
  } else if (parsedResult.type === "raw") {
    body = <pre className="tool-call-section-pre">{parsedResult.text}</pre>;
  }

  return (
    <ToolCallNode
      toolName={toolCall.name}
      category="swarm"
      displayName={displayName}
      displayNameTitle={displayContent || undefined}
      status={effectiveStatus}
      meta={meta}
      className="tool-call-swarm"
    >
      {body ? (
        <div className="tool-call-body tool-call-swarm-body">{body}</div>
      ) : null}
    </ToolCallNode>
  );
};
