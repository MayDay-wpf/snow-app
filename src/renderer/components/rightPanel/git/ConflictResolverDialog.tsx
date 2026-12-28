import {
  AlertTriangle,
  FileText,
  GitMerge,
  Loader2,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../../../i18n";
import "./ConflictResolverDialog.css";

type ConflictResolverDialogProps = {
  open: boolean;
  repoPath: string;
  filePaths: string[];
  onClose: () => void;
  onResolved: () => void;
  onOpenFile?: (absolutePath: string) => void;
};

type ResolveStrategy = "ours" | "theirs" | "both";

type AiState = {
  status: "streaming" | "done" | "error";
  text: string;
  streamId: string;
  error?: string;
};

const createStreamId = (): string =>
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `ai-${Date.now()}-${Math.random().toString(36).slice(2)}`;

const toErrorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const joinRepoPath = (repoPath: string, filePath: string): string =>
  `${repoPath.replace(/[\\/]+$/, "")}/${filePath}`;

/** 冲突解决对话框：逐文件选择 ours/theirs/both，支持 AI 合并建议与打开文件。 */
export function ConflictResolverDialog({
  open,
  repoPath,
  filePaths,
  onClose,
  onResolved,
  onOpenFile,
}: ConflictResolverDialogProps): React.JSX.Element | null {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDivElement>(null);
  const activeStreams = useRef<Map<string, string>>(new Map());
  const prevRepoRef = useRef(repoPath);
  const mountedRef = useRef(true);
  const [files, setFiles] = useState<string[]>(filePaths);
  const [resolvingPath, setResolvingPath] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [aiStates, setAiStates] = useState<Record<string, AiState>>({});
  const filesKey = filePaths.join("\n");

  const abortAllStreams = useCallback((): void => {
    activeStreams.current.forEach((streamId) => {
      void window.snow.abortGitAiAssist(streamId).catch(() => {
        // 中止失败不影响界面关闭
      });
    });
    activeStreams.current.clear();
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeStreams.current.forEach((streamId) => {
        void window.snow.abortGitAiAssist(streamId).catch(() => {
          // 卸载时忽略中止错误
        });
      });
      activeStreams.current.clear();
    };
  }, []);

  // 打开时重置会话状态并聚焦对话框（ESC 依赖焦点在对话框内）
  useEffect(() => {
    if (!open) {
      return;
    }
    setAiStates({});
    setRowErrors({});
    setResolvingPath(null);
    dialogRef.current?.focus();
  }, [open]);

  // 文件列表内容变化时同步；父组件重渲染但内容未变时不覆盖本地已移除项
  useEffect(() => {
    if (!open) {
      return;
    }
    setFiles(filePaths);
  }, [open, repoPath, filesKey]);

  // 关闭时中止仍在进行的 AI 流
  useEffect(() => {
    if (open) {
      return;
    }
    abortAllStreams();
    setAiStates({});
    setRowErrors({});
    setResolvingPath(null);
  }, [open, abortAllStreams]);

  // 仓库切换时清理
  useEffect(() => {
    if (prevRepoRef.current === repoPath) {
      return;
    }
    prevRepoRef.current = repoPath;
    abortAllStreams();
    setAiStates({});
    setRowErrors({});
    setResolvingPath(null);
  }, [repoPath, abortAllStreams]);

  const handleClose = useCallback((): void => {
    if (resolvingPath !== null) {
      return;
    }
    abortAllStreams();
    onClose();
  }, [resolvingPath, abortAllStreams, onClose]);

  const handleResolve = async (
    filePath: string,
    strategy: ResolveStrategy,
  ): Promise<void> => {
    if (resolvingPath !== null) {
      return;
    }
    setResolvingPath(filePath);
    setRowErrors((prev) => {
      if (!(filePath in prev)) {
        return prev;
      }
      const next = { ...prev };
      delete next[filePath];
      return next;
    });
    try {
      const result = await window.snow.gitResolveConflict(
        repoPath,
        filePath,
        strategy,
      );
      if (!mountedRef.current) {
        return;
      }
      if (!result.success) {
        setRowErrors((prev) => ({
          ...prev,
          [filePath]:
            result.message ||
            t("git.operationFailedGeneric", { defaultValue: "操作失败" }),
        }));
        return;
      }
      // 已解决的文件不再需要 AI 流
      const streamId = activeStreams.current.get(filePath);
      if (streamId) {
        activeStreams.current.delete(filePath);
        void window.snow.abortGitAiAssist(streamId).catch(() => {
          // 忽略中止错误
        });
      }
      setFiles((prev) => prev.filter((item) => item !== filePath));
      setAiStates((prev) => {
        if (!(filePath in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[filePath];
        return next;
      });
      setRowErrors((prev) => {
        if (!(filePath in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[filePath];
        return next;
      });
      onResolved();
    } catch (cause) {
      if (!mountedRef.current) {
        return;
      }
      setRowErrors((prev) => ({
        ...prev,
        [filePath]: toErrorMessage(cause),
      }));
    } finally {
      if (mountedRef.current) {
        setResolvingPath((current) => (current === filePath ? null : current));
      }
    }
  };

  const handleAiToggle = (filePath: string): void => {
    const existing = aiStates[filePath];
    if (existing?.status === "streaming") {
      activeStreams.current.delete(filePath);
      void window.snow.abortGitAiAssist(existing.streamId).catch(() => {
        // 忽略中止错误
      });
      if (mountedRef.current) {
        setAiStates((prev) => {
          const current = prev[filePath];
          if (!current || current.streamId !== existing.streamId) {
            return prev;
          }
          return { ...prev, [filePath]: { ...current, status: "done" } };
        });
      }
      return;
    }

    const streamId = createStreamId();
    activeStreams.current.set(filePath, streamId);
    setAiStates((prev) => ({
      ...prev,
      [filePath]: { status: "streaming", text: "", streamId },
    }));

    void window.snow
      .gitAiAssist(
        repoPath,
        "conflict_suggestion",
        filePath,
        streamId,
        (chunk) => {
          if (!chunk.contentDelta) {
            return;
          }
          if (activeStreams.current.get(filePath) !== streamId) {
            return;
          }
          if (!mountedRef.current) {
            return;
          }
          setAiStates((prev) => {
            const current = prev[filePath];
            if (!current || current.streamId !== streamId) {
              return prev;
            }
            return {
              ...prev,
              [filePath]: {
                ...current,
                text: current.text + chunk.contentDelta,
              },
            };
          });
        },
      )
      .then((result) => {
        if (activeStreams.current.get(filePath) !== streamId) {
          return;
        }
        activeStreams.current.delete(filePath);
        if (!mountedRef.current) {
          return;
        }
        setAiStates((prev) => {
          const current = prev[filePath];
          if (!current || current.streamId !== streamId) {
            return prev;
          }
          if (result.status === "error") {
            return {
              ...prev,
              [filePath]: {
                ...current,
                status: "error",
                error:
                  result.failureReason ||
                  t("git.conflictAiFailed", {
                    defaultValue: "AI 建议生成失败",
                  }),
              },
            };
          }
          return {
            ...prev,
            [filePath]: {
              ...current,
              status: "done",
              text: result.content || current.text,
            },
          };
        });
      })
      .catch((cause) => {
        if (activeStreams.current.get(filePath) !== streamId) {
          return;
        }
        activeStreams.current.delete(filePath);
        if (!mountedRef.current) {
          return;
        }
        setAiStates((prev) => {
          const current = prev[filePath];
          if (!current || current.streamId !== streamId) {
            return prev;
          }
          return {
            ...prev,
            [filePath]: {
              ...current,
              status: "error",
              error: toErrorMessage(cause),
            },
          };
        });
      });
  };

  if (!open) {
    return null;
  }

  const count = files.length;

  return createPortal(
    <div
      className="conflict-resolver-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          handleClose();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          handleClose();
        }
      }}
    >
      <div
        className="conflict-resolver-dialog"
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={t("git.conflictResolverTitle", {
          defaultValue: "解决冲突",
        })}
      >
        <div className="conflict-resolver-header">
          <div className="conflict-resolver-title">
            <GitMerge size={16} strokeWidth={1.8} aria-hidden="true" />
            <span>
              {t("git.conflictResolverTitle", { defaultValue: "解决冲突" })}
            </span>
            {count > 0 ? (
              <span className="conflict-resolver-count">
                {t("git.conflictCount", {
                  defaultValue: "冲突 {{count}} 个",
                  values: { count },
                })}
              </span>
            ) : null}
          </div>
          <button
            type="button"
            className="conflict-resolver-close"
            onClick={handleClose}
            disabled={resolvingPath !== null}
            aria-label={t("common.close", { defaultValue: "关闭" })}
          >
            <X size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>
        <div className="conflict-resolver-body">
          {count === 0 ? (
            <div className="conflict-resolver-empty">
              {t("git.conflictNone", { defaultValue: "没有待解决的冲突文件" })}
            </div>
          ) : (
            <ul className="conflict-resolver-list">
              {files.map((filePath) => {
                const ai = aiStates[filePath];
                const rowError = rowErrors[filePath];
                const isResolving = resolvingPath === filePath;
                const resolveDisabled = resolvingPath !== null;
                const aiStreaming = ai?.status === "streaming";
                return (
                  <li key={filePath} className="conflict-resolver-item">
                    <div className="conflict-resolver-row">
                      <span className="conflict-resolver-path" title={filePath}>
                        <AlertTriangle
                          size={13}
                          strokeWidth={1.8}
                          aria-hidden="true"
                          className="conflict-resolver-path-icon"
                        />
                        <span className="conflict-resolver-path-text">
                          {filePath}
                        </span>
                      </span>
                      <div className="conflict-resolver-actions">
                        {isResolving ? (
                          <Loader2
                            size={13}
                            className="spin"
                            aria-hidden="true"
                          />
                        ) : null}
                        <button
                          type="button"
                          className="conflict-resolver-btn"
                          disabled={resolveDisabled}
                          onClick={() => void handleResolve(filePath, "ours")}
                        >
                          {t("git.conflictUseOurs", {
                            defaultValue: "采用当前",
                          })}
                        </button>
                        <button
                          type="button"
                          className="conflict-resolver-btn"
                          disabled={resolveDisabled}
                          onClick={() => void handleResolve(filePath, "theirs")}
                        >
                          {t("git.conflictUseTheirs", {
                            defaultValue: "采用传入",
                          })}
                        </button>
                        <button
                          type="button"
                          className="conflict-resolver-btn"
                          disabled={resolveDisabled}
                          onClick={() => void handleResolve(filePath, "both")}
                        >
                          {t("git.conflictKeepBoth", {
                            defaultValue: "两者保留",
                          })}
                        </button>
                        <button
                          type="button"
                          className={`conflict-resolver-btn ai${aiStreaming ? " is-streaming" : ""}`}
                          disabled={resolveDisabled}
                          onClick={() => handleAiToggle(filePath)}
                        >
                          {aiStreaming ? (
                            <Square
                              size={11}
                              strokeWidth={2}
                              aria-hidden="true"
                            />
                          ) : (
                            <Sparkles
                              size={12}
                              strokeWidth={1.8}
                              aria-hidden="true"
                            />
                          )}
                          {aiStreaming
                            ? t("git.conflictAiStop", { defaultValue: "停止" })
                            : t("git.conflictAiSuggest", {
                                defaultValue: "AI 建议",
                              })}
                        </button>
                        {onOpenFile ? (
                          <button
                            type="button"
                            className="conflict-resolver-btn"
                            onClick={() =>
                              onOpenFile(joinRepoPath(repoPath, filePath))
                            }
                          >
                            <FileText
                              size={12}
                              strokeWidth={1.8}
                              aria-hidden="true"
                            />
                            {t("git.conflictOpenFile", {
                              defaultValue: "查看文件",
                            })}
                          </button>
                        ) : null}
                      </div>
                    </div>
                    {rowError ? (
                      <div className="conflict-resolver-error" role="alert">
                        {rowError}
                      </div>
                    ) : null}
                    {ai ? (
                      <div className="conflict-resolver-ai">
                        <div className="conflict-resolver-ai-head">
                          <span>
                            {t("git.conflictAiTitle", {
                              defaultValue: "AI 合并建议",
                            })}
                          </span>
                          {aiStreaming ? (
                            <span className="conflict-resolver-ai-status">
                              <Loader2
                                size={11}
                                className="spin"
                                aria-hidden="true"
                              />
                              {t("git.conflictAiGenerating", {
                                defaultValue: "生成中…",
                              })}
                            </span>
                          ) : null}
                        </div>
                        {ai.text ? (
                          <div className="conflict-resolver-ai-text">
                            {ai.text}
                          </div>
                        ) : aiStreaming ? null : (
                          <div className="conflict-resolver-ai-empty">
                            {t("git.conflictAiEmpty", {
                              defaultValue: "暂无建议",
                            })}
                          </div>
                        )}
                        {ai.error ? (
                          <div className="conflict-resolver-error" role="alert">
                            {ai.error}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <div className="conflict-resolver-footer">
          <button
            type="button"
            className="conflict-resolver-btn"
            onClick={handleClose}
            disabled={resolvingPath !== null}
          >
            {t("common.close", { defaultValue: "关闭" })}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
