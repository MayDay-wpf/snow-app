import { Check, Copy, Square, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { tGlobal, useI18n } from "../../../i18n";
import "./AiAssistDialog.css";

export type AiAssistTask =
  | "explain_commit"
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
};

type RunStatus = "running" | "done" | "error";

const toErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** AI 辅助流式对话框：打开即生成，支持停止与复制。 */
export function AiAssistDialog({
  open,
  repoPath,
  title,
  task,
  payload,
  onClose,
}: AiAssistDialogProps): React.JSX.Element | null {
  const { t } = useI18n();
  const [text, setText] = useState("");
  const [status, setStatus] = useState<RunStatus>("done");
  const [error, setError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const [copied, setCopied] = useState(false);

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
