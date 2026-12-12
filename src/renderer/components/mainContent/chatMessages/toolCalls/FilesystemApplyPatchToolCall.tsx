import { useCallback, useMemo } from "react";
import { Trash2 } from "lucide-react";
import type { ToolCallInfo } from "../utils/conversationTypes";
import { ToolCallNode } from "./shared/ToolCallNode";
import { HtmlFilePreviewButton } from "./shared/HtmlFilePreviewButton";
import { getFileName } from "./shared/formatters";
import { MiniDiffViewer } from "./shared/MiniDiffViewer";
import { localizeToolError } from "./shared/toolErrorDisplay";
import { getFileTypeIcon } from "../../../../utils/fileIcons";
import {
  rightPanelEvents,
  type OpenFileDiffPreviewPayload,
} from "../../../rightPanel/rightPanelEvents";
import { useI18n } from "../../../../i18n";
import {
  decodeCreatePatchContent,
  extractStreamingApplyPatchMeta,
  normalizeApplyPatchOpType,
  parseApplyPatchArgs,
  reconstructV4aDiff,
  type ApplyPatchOpType,
} from "./applyPatchParser";

type FilesystemApplyPatchToolCallProps = {
  toolCall: ToolCallInfo;
};

type ParsedApplyPatchResult =
  | {
      type: "success";
      operation: ApplyPatchOpType;
      filePath: string;
      summary: string;
      addedLines?: number;
      removedLines?: number;
    }
  | { type: "error"; message: string }
  | { type: "raw"; text: string }
  | { type: "empty" };

const parseResult = (result: string | undefined): ParsedApplyPatchResult => {
  if (!result) {
    return { type: "empty" };
  }
  try {
    const parsed: unknown = JSON.parse(result);
    if (typeof parsed === "object" && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      if (typeof record.error === "string") {
        return { type: "error", message: record.error };
      }
      if (record.success === true) {
        const filePath =
          typeof record.filePath === "string"
            ? record.filePath
            : typeof record.path === "string"
              ? record.path
              : "";
        return {
          type: "success",
          operation: normalizeApplyPatchOpType(record.operation),
          filePath,
          summary: typeof record.summary === "string" ? record.summary : "",
          addedLines:
            typeof record.addedLines === "number"
              ? record.addedLines
              : undefined,
          removedLines:
            typeof record.removedLines === "number"
              ? record.removedLines
              : undefined,
        };
      }
    }
    return { type: "raw", text: result };
  } catch {
    return { type: "raw", text: result };
  }
};

export const FilesystemApplyPatchToolCall = ({
  toolCall,
}: FilesystemApplyPatchToolCallProps): React.JSX.Element => {
  const { t } = useI18n();
  const parsedArgs = useMemo(
    () => parseApplyPatchArgs(toolCall.arguments),
    [toolCall.arguments],
  );
  const parsedResult = useMemo(
    () => parseResult(toolCall.result),
    [toolCall.result],
  );
  const streamingMeta = useMemo(
    () =>
      parsedArgs ? {} : extractStreamingApplyPatchMeta(toolCall.arguments),
    [parsedArgs, toolCall.arguments],
  );

  const hasError = parsedResult.type === "error";
  const effectiveStatus = hasError ? "error" : toolCall.status;

  const opType: ApplyPatchOpType =
    parsedArgs?.opType && parsedArgs.opType !== "unknown"
      ? parsedArgs.opType
      : parsedResult.type === "success" && parsedResult.operation !== "unknown"
        ? parsedResult.operation
        : streamingMeta.opType ?? "update_file";

  const filePath =
    parsedArgs?.filePath ||
    (parsedResult.type === "success" ? parsedResult.filePath : "") ||
    streamingMeta.filePath ||
    "apply_patch";
  const fileName = getFileName(filePath);

  const diffPreview = useMemo(() => {
    if (hasError || !parsedArgs?.diff) return null;
    if (opType === "create_file") {
      const content = decodeCreatePatchContent(parsedArgs.diff);
      const additions = content ? content.split("\n").length : 0;
      return {
        oldContent: "",
        newContent: content,
        additions,
        deletions: 0,
      };
    }
    if (opType === "update_file") {
      const reconstructed = reconstructV4aDiff(parsedArgs.diff);
      return {
        oldContent: reconstructed.oldContent,
        newContent: reconstructed.newContent,
        additions: reconstructed.additions,
        deletions: reconstructed.deletions,
      };
    }
    return null;
  }, [hasError, opType, parsedArgs]);

  const additions =
    diffPreview?.additions ??
    (parsedResult.type === "success" ? parsedResult.addedLines ?? 0 : 0);
  const deletions =
    diffPreview?.deletions ??
    (parsedResult.type === "success" ? parsedResult.removedLines ?? 0 : 0);

  const handleOpenInTab = useCallback(() => {
    if (!diffPreview) return;
    const payload: OpenFileDiffPreviewPayload = {
      fileName,
      filePath,
      oldContent: diffPreview.oldContent,
      newContent: diffPreview.newContent,
      changeType: opType === "create_file" ? "added" : "modified",
    };
    rightPanelEvents.emit("open-file-diff-preview", payload);
  }, [diffPreview, fileName, filePath, opType]);

  const opLabel =
    opType === "create_file"
      ? t("toolCall.applyPatch.create", { defaultValue: "Create" })
      : opType === "delete_file"
        ? t("toolCall.applyPatch.delete", { defaultValue: "Delete" })
        : t("toolCall.applyPatch.update", { defaultValue: "Update" });

  const opModifier =
    opType === "create_file"
      ? "create"
      : opType === "delete_file"
        ? "delete"
        : "update";

  const category =
    opType === "create_file"
      ? "create"
      : opType === "delete_file"
        ? "generic"
        : "edit";

  return (
    <ToolCallNode
      toolName={toolCall.name}
      category={category}
      badgeIcon={
        opType === "delete_file" ? (
          <Trash2
            size={10}
            className="tool-call-tool-name-icon"
            aria-hidden="true"
          />
        ) : undefined
      }
      displayName={
        <>
          {getFileTypeIcon(fileName, false, false, {
            size: 13,
            className: "tcn-file-icon",
            "aria-hidden": true,
          })}
          {fileName}
        </>
      }
      displayNameTitle={filePath}
      displayNameDataPath={filePath}
      status={effectiveStatus}
      meta={
        <>
          <span className={`tool-call-patch-op tool-call-patch-op--${opModifier}`}>
            {opLabel}
          </span>
          {!hasError && (additions > 0 || deletions > 0) ? (
            <span className="tool-call-diff-stats">
              {additions > 0 ? (
                <span className="tool-call-diff-add">+{additions}</span>
              ) : null}
              {deletions > 0 ? (
                <span className="tool-call-diff-del">-{deletions}</span>
              ) : null}
            </span>
          ) : null}
          {opType !== "delete_file" ? (
            <HtmlFilePreviewButton
              filePath={filePath}
              enabled={
                toolCall.status === "completed" &&
                parsedResult.type === "success"
              }
            />
          ) : null}
        </>
      }
      className="tool-call-filesystem-edit tool-call-apply-patch"
      lazyBody
    >
      <div className="tool-call-body">
        <div className="tool-call-file-path" data-path={filePath}>
          {filePath}
        </div>
        {hasError ? (
          <div className="tool-call-error">
            <span>{localizeToolError(t, parsedResult.message)}</span>
          </div>
        ) : null}

        {parsedResult.type === "success" && parsedResult.summary ? (
          <div className="tool-call-success-row">{parsedResult.summary}</div>
        ) : null}

        {diffPreview ? (
          <MiniDiffViewer
            fileName={fileName}
            oldContent={diffPreview.oldContent}
            newContent={diffPreview.newContent}
            onOpenInTab={handleOpenInTab}
            openInTabLabel={t("rightPanel.openInNewTab")}
          />
        ) : null}

        {opType === "delete_file" && !hasError ? (
          <div className="tool-call-patch-delete-notice">
            <Trash2 size={13} aria-hidden="true" />
            <span>
              {t("toolCall.applyPatch.deletedNotice", {
                defaultValue: "File deleted",
              })}
            </span>
          </div>
        ) : null}

        {parsedResult.type === "raw" ? (
          <pre className="tool-call-section-pre">{parsedResult.text}</pre>
        ) : null}

        {parsedResult.type === "empty" &&
        !hasError &&
        !diffPreview &&
        opType !== "delete_file" ? (
          <div className="tool-call-pending">
            {parsedArgs ? (
              <pre className="tool-call-section-pre">
                {JSON.stringify(parsedArgs, null, 2)}
              </pre>
            ) : (
              <span className="tool-call-section-label">No arguments</span>
            )}
          </div>
        ) : null}
      </div>
    </ToolCallNode>
  );
};
