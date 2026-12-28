import { Check, Copy, Square, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { tGlobal, useI18n } from "../../../i18n";
import "./AiAssistDialog.css";

export type AiAssistTask =
  | "explain_commit"
  | "review_staged"
  | "conflict_suggestion"
  | "pr_description"
  | "branch_name";

export type AiAssistDialogProps = {
  open: boolean;
  repoPath: string;
  title: string;
  task: AiAssistTask;
  payload: string;
  onClose: () => void;
  directoryId?: string;
};

type RunStatus = "running" | "done" | "error";

type ReviewDraft = {
  path: string;
  side: "old" | "new";
  lineNumber: number;
  content: string;
};

type DraftWriteState = {
  status: "writing" | "written" | "error";
  error?: string;
};

const toErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** 从流式文本截取首个 [ 到最后一个 ] 解析草稿数组，失败返回 null。 */
const parseReviewDrafts = (raw: string): ReviewDraft[] | null => {
  const start = raw.indexOf("[");
  const end = raw.lastIndexOf("]");
  if (start < 0 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(raw.slice(start, end + 1));
    if (!Array.isArray(parsed)) return null;
    const drafts: ReviewDraft[] = [];
    for (const item of parsed) {
      if (typeof item !== "object" || item === null) continue;
      const record = item as Record<string, unknown>;
      const path = typeof record.path === "string" ? record.path.trim() : "";
      const rawLine = record.lineNumber;
      const lineNumber =
        typeof rawLine === "number" ? rawLine : Number(rawLine);
      const content =
        typeof record.content === "string" ? record.content.trim() : "";
      if (
        !path ||
        !Number.isFinite(lineNumber) ||
        lineNumber <= 0 ||
        !content
      ) {
        continue;
      }
      drafts.push({
        path,
        side: record.side === "old" ? "old" : "new",
        lineNumber: Math.floor(lineNumber),
        content,
      });
    }
    return drafts;
  } catch {
    return null;
  }
};

/** AI 辅助流式对话框：打开即生成，支持停止/复制与审查草稿写入 Diff 评论。 */
export function AiAssistDialog({
  open,
  repoPath,
  title,
  task,
  payload,
  onClose,
  directoryId,
}: AiAssistDialogProps): React.JSX.Element | null {
  const { t } = useI18n();
  const [text, setText] = useState("");
  const [status, setStatus] = useState<RunStatus>("done");
  const [error, setError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const [copied, setCopied] = useState(false);
  const [draftStates, setDraftStates] = useState<
    Record<string, DraftWriteState>
  >({});

  const streamIdRef = useRef<string | null>(null);
  const abortedRef = useRef<string | null>(null);
  const copiedTimerRef = useRef<number | null>(null);

  // open 或任务/输入变化时自动开始流式生成
  useEffect(() => {
    if (!open) return undefined;
    const streamId = `ai-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let settled = false;
    let cancelled = false;
    streamIdRef.current = streamId;
    abortedRef.current = null;
    setText("");
    setError(null);
    setStatus("running");
    setStopping(false);
    setCopied(false);
    setDraftStates({});

    window.snow
      .gitAiAssist(repoPath, task, payload, streamId, (chunk) => {
        if (cancelled || abortedRef.current === streamId) return;
        if (chunk.contentDelta) {
          setText((prev) => prev + chunk.contentDelta);
        }
      })
      .then((result) => {
        settled = true;
        if (cancelled) return;
        if (abortedRef.current === streamId) {
          if (result.content) setText(result.content);
          setStatus("done");
          setStopping(false);
          return;
        }
        if (result.status === "error") {
          setError(
            result.failureReason ||
              result.content ||
              tGlobal("git.aiAssistFailed", { defaultValue: "生成失败" }),
          );
          setStatus("error");
          return;
        }
        if (result.content) {
          setText(result.content);
        }
        setStatus("done");
      })
      .catch((err: unknown) => {
        settled = true;
        if (cancelled) return;
        if (abortedRef.current === streamId) {
          setStatus("done");
          setStopping(false);
          return;
        }
        setError(toErrorMessage(err));
        setStatus("error");
      });

    return () => {
      cancelled = true;
      if (!settled) {
        void window.snow.abortGitAiAssist(streamId);
      }
      if (streamIdRef.current === streamId) {
        streamIdRef.current = null;
      }
    };
  }, [open, repoPath, task, payload]);

  useEffect(() => {
    if (!open) return undefined;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [open, onClose]);

  useEffect(
    () => () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    },
    [],
  );

  const handleOverlayMouseDown = useCallback(
    (event: React.MouseEvent<HTMLDivElement>): void => {
      if (event.target === event.currentTarget) {
        onClose();
      }
    },
    [onClose],
  );

  const handleStop = useCallback((): void => {
    const streamId = streamIdRef.current;
    if (!streamId) return;
    abortedRef.current = streamId;
    setStopping(true);
    void window.snow
      .abortGitAiAssist(streamId)
      .catch(() => false)
      .finally(() => {
        setStopping(false);
        setStatus((prev) => (prev === "running" ? "done" : prev));
      });
  }, []);

  const handleCopy = useCallback((): void => {
    if (!text) return;
    void window.snow
      .writeClipboardText(text)
      .then(() => {
        setCopied(true);
        if (copiedTimerRef.current !== null) {
          window.clearTimeout(copiedTimerRef.current);
        }
        copiedTimerRef.current = window.setTimeout(() => {
          setCopied(false);
          copiedTimerRef.current = null;
        }, 1600);
      })
      .catch((err: unknown) => {
        setError(toErrorMessage(err));
      });
  }, [text]);

  const reviewDrafts = useMemo(
    () => (task === "review_staged" ? parseReviewDrafts(text) : null),
    [task, text],
  );

  const handleWriteDraft = useCallback(
    async (key: string, draft: ReviewDraft): Promise<void> => {
      if (!directoryId) return;
      setDraftStates((prev) => ({
        ...prev,
        [key]: { status: "writing" },
      }));
      try {
        await window.snow.createDiffReviewComment(
          directoryId,
          draft.path,
          draft.side,
          draft.lineNumber,
          "",
          draft.content,
        );
        setDraftStates((prev) => ({
          ...prev,
          [key]: { status: "written" },
        }));
      } catch (err: unknown) {
        setDraftStates((prev) => ({
          ...prev,
          [key]: { status: "error", error: toErrorMessage(err) },
        }));
      }
    },
    [directoryId],
  );

  if (!open) return null;

  return createPortal(
    <div
      className="ai-assist-overlay"
      data-esc-panel
      onMouseDown={handleOverlayMouseDown}
    >
      <div
        aria-label={title}
        aria-modal="true"
        className="ai-assist-dialog"
        role="dialog"
      >
        <div className="ai-assist-header">
          <h3 className="ai-assist-title">{title}</h3>
          <button
            aria-label={t("git.aiAssistClose", { defaultValue: "关闭" })}
            className="ai-assist-icon-btn"
            onClick={onClose}
            title={t("git.aiAssistClose", { defaultValue: "关闭" })}
            type="button"
          >
            <X size={16} strokeWidth={1.9} />
          </button>
        </div>

        <div className="ai-assist-body">
          {error && (
            <p className="ai-assist-error" role="alert">
              {error}
            </p>
          )}
          {text ? (
            <pre className="ai-assist-text">{text}</pre>
          ) : (
            status === "running" && (
              <p className="ai-assist-hint">
                {t("git.aiAssistGenerating", { defaultValue: "生成中..." })}
              </p>
            )
          )}

          {task === "review_staged" &&
            reviewDrafts &&
            reviewDrafts.length > 0 && (
              <div className="ai-assist-drafts">
                <h4 className="ai-assist-drafts-title">
                  {t("git.aiReviewDrafts", { defaultValue: "审查意见草稿" })} (
                  {reviewDrafts.length})
                </h4>
                {!directoryId && (
                  <p className="ai-assist-hint">
                    {t("git.aiReviewNoDirectory", {
                      defaultValue: "缺少目录上下文，无法写入 Diff 评论",
                    })}
                  </p>
                )}
                {reviewDrafts.map((draft) => {
                  const key = `${draft.path}|${draft.side}|${draft.lineNumber}|${draft.content}`;
                  const writeState = draftStates[key];
                  const disabled =
                    !directoryId ||
                    writeState?.status === "writing" ||
                    writeState?.status === "written";
                  return (
                    <div className="ai-assist-draft" key={key}>
                      <div className="ai-assist-draft-head">
                        <span
                          className="ai-assist-draft-location"
                          title={`${draft.path}:${draft.lineNumber}`}
                        >
                          {draft.path}:{draft.lineNumber}
                        </span>
                        <span className="ai-assist-draft-side">
                          {draft.side === "old"
                            ? t("git.aiReviewSideOld", {
                                defaultValue: "旧文件",
                              })
                            : t("git.aiReviewSideNew", {
                                defaultValue: "新文件",
                              })}
                        </span>
                      </div>
                      <p className="ai-assist-draft-content">{draft.content}</p>
                      <div className="ai-assist-draft-actions">
                        {writeState?.status === "error" && writeState.error && (
                          <span className="ai-assist-draft-error" role="alert">
                            {writeState.error}
                          </span>
                        )}
                        <button
                          className="ai-assist-btn secondary"
                          disabled={disabled}
                          onClick={() => void handleWriteDraft(key, draft)}
                          type="button"
                        >
                          {writeState?.status === "written"
                            ? t("git.aiReviewWritten", {
                                defaultValue: "已写入",
                              })
                            : writeState?.status === "writing"
                              ? t("git.aiReviewWriting", {
                                  defaultValue: "写入中...",
                                })
                              : t("git.aiReviewWriteComment", {
                                  defaultValue: "写入 Diff 评论",
                                })}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

          {task === "review_staged" &&
            reviewDrafts &&
            reviewDrafts.length === 0 &&
            status !== "running" &&
            !error && (
              <p className="ai-assist-hint">
                {t("git.aiReviewNoIssues", {
                  defaultValue: "未发现需要评论的问题",
                })}
              </p>
            )}
        </div>

        <div className="ai-assist-footer">
          <span className="ai-assist-status">
            {status === "running"
              ? t("git.aiAssistGenerating", { defaultValue: "生成中..." })
              : ""}
          </span>
          <div className="ai-assist-actions">
            {status === "running" && (
              <button
                className="ai-assist-btn secondary"
                disabled={stopping}
                onClick={handleStop}
                type="button"
              >
                <Square size={12} strokeWidth={1.8} />
                {t("git.aiAssistStop", { defaultValue: "停止" })}
              </button>
            )}
            {status !== "running" && text && (
              <button
                className="ai-assist-btn secondary"
                onClick={handleCopy}
                type="button"
              >
                {copied ? (
                  <Check size={13} strokeWidth={1.8} />
                ) : (
                  <Copy size={13} strokeWidth={1.8} />
                )}
                {copied
                  ? t("git.aiAssistCopied", { defaultValue: "已复制" })
                  : t("git.aiAssistCopy", { defaultValue: "复制" })}
              </button>
            )}
            <button
              className="ai-assist-btn primary"
              onClick={onClose}
              type="button"
            >
              {t("git.aiAssistClose", { defaultValue: "关闭" })}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
