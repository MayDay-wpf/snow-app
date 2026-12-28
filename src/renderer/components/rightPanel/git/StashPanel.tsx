import { ChevronDown, Eye, Loader2, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { GitDiffResult, GitStashEntry } from "../../../../preload";
import { useI18n } from "../../../i18n";
import { GitDiffView } from "../../common/GitDiffView";
import { parseGitDate } from "./gitGraphUtils";
import "./StashPanel.css";

type StashPanelProps = {
  repoPath: string;
  onRefresh: () => void;
};

type StashDiffSection = {
  fileName: string;
  patch: string;
  hasHunks: boolean;
};

const toErrorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/** 兜底去除 "WIP on branch: " / "On branch: " 前缀（后端通常已剥离）。 */
const stripStashPrefix = (message: string): string => {
  const trimmed = message.trim();
  const match = /^(?:WIP on|On) [^:]+:\s*(.*)$/.exec(trimmed);
  return match ? match[1] || trimmed : trimmed;
};

const formatShortDate = (value: string | null): string => {
  if (!value) return "";
  const date = parseGitDate(value);
  if (!date) return value;
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate(),
  )} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

/** 按文件拆分 stash diff，多文件 patch 逐段交给 GitDiffView。 */
const splitPatchSections = (patch: string): StashDiffSection[] => {
  const text = patch.replace(/\r\n/g, "\n");
  return text
    .split(/^(?=diff --git )/m)
    .filter((chunk) => chunk.trim().length > 0)
    .map((chunk) => {
      const diffHeader = /^diff --git a\/(.+?) b\/(.+)$/m.exec(chunk);
      const plusHeader = /^\+\+\+ (?:b\/)?(.+)$/m.exec(chunk);
      const fileName = (diffHeader?.[2] ?? plusHeader?.[1] ?? "stash").trim();
      return {
        fileName,
        patch: chunk.endsWith("\n") ? chunk : `${chunk}\n`,
        hasHunks: /^@@ /m.test(chunk),
      };
    });
};

/** Stash 区块：创建、查看 diff、pop/apply/drop。 */
export function StashPanel({
  repoPath,
  onRefresh,
}: StashPanelProps): React.JSX.Element {
  const { t } = useI18n();
  const [entries, setEntries] = useState<GitStashEntry[]>([]);
  const [message, setMessage] = useState("");
  const [includeUntracked, setIncludeUntracked] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDrop, setConfirmDrop] = useState<number | null>(null);
  const [diffTarget, setDiffTarget] = useState<GitStashEntry | null>(null);
  const [diffResult, setDiffResult] = useState<GitDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem("git-collapse-stash") === "true";
    } catch {
      return false;
    }
  });
  const listGeneration = useRef(0);
  const diffGeneration = useRef(0);
  const diffDialogRef = useRef<HTMLDivElement>(null);
  const repoRef = useRef(repoPath);
  repoRef.current = repoPath;

  const loadEntries = useCallback(async (): Promise<void> => {
    const token = ++listGeneration.current;
    try {
      const list = await window.snow.gitStashList(repoPath);
      if (token === listGeneration.current) {
        setEntries(list);
      }
    } catch (cause) {
      if (token === listGeneration.current) {
        setEntries([]);
        setError(toErrorMessage(cause));
      }
    }
  }, [repoPath]);

  // 挂载与仓库切换时重置并加载
  useEffect(() => {
    setEntries([]);
    setMessage("");
    setIncludeUntracked(false);
    setPending(null);
    setError(null);
    setConfirmDrop(null);
    setDiffTarget(null);
    setDiffResult(null);
    setDiffLoading(false);
    void loadEntries();
    return () => {
      listGeneration.current++;
      diffGeneration.current++;
    };
  }, [loadEntries]);

  useEffect(() => {
    if (!diffTarget) return undefined;
    diffDialogRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      diffGeneration.current++;
      setDiffTarget(null);
      setDiffResult(null);
      setDiffLoading(false);
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [diffTarget]);

  const runAction = async (
    key: string,
    operation: () => Promise<{ success: boolean; message: string }>,
    onSuccess?: () => void,
  ): Promise<void> => {
    if (pending) return;
    const activeRepo = repoPath;
    setPending(key);
    setError(null);
    setConfirmDrop(null);
    try {
      const result = await operation();
      if (repoRef.current !== activeRepo) return;
      if (!result.success) {
        setError(
          result.message ||
            t("git.operationFailedGeneric", { defaultValue: "操作失败" }),
        );
        return;
      }
      onSuccess?.();
      await loadEntries();
      if (repoRef.current !== activeRepo) return;
      onRefresh();
    } catch (cause) {
      if (repoRef.current === activeRepo) {
        setError(toErrorMessage(cause));
      }
    } finally {
      if (repoRef.current === activeRepo) {
        setPending(null);
      }
    }
  };

  const handleCreate = (): void => {
    if (pending) return;
    const trimmed = message.trim();
    void runAction(
      "push",
      () =>
        window.snow.gitStashPush(
          repoPath,
          trimmed || undefined,
          includeUntracked,
        ),
      () => setMessage(""),
    );
  };

  const handleApply = (entry: GitStashEntry): void => {
    void runAction(`apply:${entry.index}`, () =>
      window.snow.gitStashApply(repoPath, entry.index),
    );
  };

  const handlePop = (entry: GitStashEntry): void => {
    void runAction(`pop:${entry.index}`, () =>
      window.snow.gitStashPop(repoPath, entry.index),
    );
  };

  const handleDrop = (entry: GitStashEntry): void => {
    void runAction(`drop:${entry.index}`, () =>
      window.snow.gitStashDrop(repoPath, entry.index),
    );
  };

  const handleOpenDiff = async (entry: GitStashEntry): Promise<void> => {
    const token = ++diffGeneration.current;
    setDiffTarget(entry);
    setDiffResult(null);
    setDiffLoading(true);
    try {
      const result = await window.snow.gitStashDiff(repoPath, entry.index);
      if (token === diffGeneration.current) {
        setDiffResult(result);
      }
    } catch (cause) {
      if (token === diffGeneration.current) {
        setDiffResult({
          content: "",
          isBinary: false,
          error: toErrorMessage(cause),
        });
      }
    } finally {
      if (token === diffGeneration.current) {
        setDiffLoading(false);
      }
    }
  };

  const closeDiff = (): void => {
    diffGeneration.current++;
    setDiffTarget(null);
    setDiffResult(null);
    setDiffLoading(false);
  };

  const toggleCollapse = (): void => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("git-collapse-stash", String(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  const diffSections = useMemo(() => {
    if (!diffResult || diffResult.error || diffResult.isBinary) return [];
    return splitPatchSections(diffResult.content);
  }, [diffResult]);
  const hunkSections = useMemo(
    () => diffSections.filter((section) => section.hasHunks),
    [diffSections],
  );
  const rawSections = useMemo(
    () => diffSections.filter((section) => !section.hasHunks),
    [diffSections],
  );

  const renderDiffBody = (): React.JSX.Element | null => {
    if (diffLoading) {
      return (
        <div className="git-stash-modal-state">
          <Loader2 size={14} className="spin" aria-hidden="true" />
          <span>
            {t("git.stashDiffLoading", { defaultValue: "加载中..." })}
          </span>
        </div>
      );
    }
    if (!diffResult) return null;
    if (diffResult.error) {
      return (
        <div className="git-stash-error" role="alert">
          {diffResult.error}
        </div>
      );
    }
    if (diffResult.isBinary) {
      return (
        <div className="git-stash-modal-state">
          {t("git.stashDiffBinary", {
            defaultValue: "二进制内容，无法显示差异",
          })}
        </div>
      );
    }
    if (!diffResult.content.trim()) {
      return (
        <div className="git-stash-modal-state">
          {t("git.stashDiffEmpty", {
            defaultValue: "该 Stash 没有可显示的差异",
          })}
        </div>
      );
    }
    if (hunkSections.length === 0) {
      return <pre className="git-stash-diff-raw">{diffResult.content}</pre>;
    }
    return (
      <div className="git-stash-diff-sections">
        {hunkSections.map((section, index) => (
          <div
            className="git-stash-diff-section"
            key={`${section.fileName}-${index}`}
          >
            <div className="git-stash-diff-file" title={section.fileName}>
              {section.fileName}
            </div>
            <GitDiffView
              fileName={section.fileName}
              patch={section.patch}
              viewMode="unified"
            />
          </div>
        ))}
        {rawSections.length > 0 ? (
          <pre className="git-stash-diff-raw">
            {rawSections.map((section) => section.patch).join("")}
          </pre>
        ) : null}
      </div>
    );
  };

  const busy = pending !== null;

  return (
    <section
      className={`git-stash-panel${collapsed ? " collapsed" : ""}`}
      aria-label={t("git.stashTitle", { defaultValue: "Stash" })}
    >
      <div className="git-stash-header">
        <div
          className="git-stash-title"
          onClick={toggleCollapse}
          role="button"
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              toggleCollapse();
            }
          }}
          title={collapsed ? t("git.expandSection") : t("git.collapseSection")}
        >
          <ChevronDown
            size={14}
            strokeWidth={1.8}
            className={`git-stash-chevron${collapsed ? " collapsed" : ""}`}
            aria-hidden="true"
          />
          <span>{t("git.stashTitle", { defaultValue: "Stash" })}</span>
          {entries.length > 0 ? (
            <span className="git-stash-count">{entries.length}</span>
          ) : null}
        </div>
        {pending === "push" ? (
          <Loader2 size={12} className="spin" aria-hidden="true" />
        ) : null}
      </div>

      <div className="git-stash-create">
        <input
          className="git-stash-input"
          type="text"
          value={message}
          placeholder={t("git.stashMessagePlaceholder", {
            defaultValue: "说明（可选）",
          })}
          aria-label={t("git.stashMessagePlaceholder", {
            defaultValue: "说明（可选）",
          })}
          disabled={busy}
          onChange={(event) => setMessage(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              handleCreate();
            }
          }}
        />
        <div className="git-stash-create-options">
          <label className="git-stash-checkbox">
            <input
              type="checkbox"
              checked={includeUntracked}
              disabled={busy}
              onChange={(event) => setIncludeUntracked(event.target.checked)}
            />
            <span>
              {t("git.stashIncludeUntracked", {
                defaultValue: "包含未跟踪文件",
              })}
            </span>
          </label>
          <button
            type="button"
            className="git-stash-btn is-primary"
            disabled={busy}
            onClick={handleCreate}
          >
            {t("git.stashSave", { defaultValue: "保存" })}
          </button>
        </div>
      </div>

      {error ? (
        <div className="git-stash-error" role="alert">
          {error}
        </div>
      ) : null}

      {entries.length > 0 ? (
        <div className="git-stash-list">
          {entries.map((entry) => {
            const refName = entry.refName || `stash@{${entry.index}}`;
            const description = stripStashPrefix(entry.message || "");
            const date = formatShortDate(entry.date);
            const confirming = confirmDrop === entry.index;
            const isDropping = pending === `drop:${entry.index}`;
            const isApplying = pending === `apply:${entry.index}`;
            const isPopping = pending === `pop:${entry.index}`;
            return (
              <div className="git-stash-item" key={refName}>
                <div className="git-stash-item-head">
                  <span className="git-stash-item-ref">{refName}</span>
                  {entry.branch ? (
                    <span
                      className="git-stash-item-branch"
                      title={entry.branch}
                    >
                      {entry.branch}
                    </span>
                  ) : null}
                  {date ? (
                    <span
                      className="git-stash-item-date"
                      title={entry.date ?? undefined}
                    >
                      {date}
                    </span>
                  ) : null}
                </div>
                <div className="git-stash-item-message" title={entry.message}>
                  {description || refName}
                </div>
                <div className="git-stash-item-actions">
                  {confirming ? (
                    <>
                      <button
                        type="button"
                        className="git-stash-item-btn is-danger"
                        disabled={busy}
                        onClick={() => handleDrop(entry)}
                      >
                        {isDropping ? (
                          <Loader2
                            size={11}
                            className="spin"
                            aria-hidden="true"
                          />
                        ) : null}
                        {t("git.stashDropConfirm", {
                          defaultValue: "确认删除",
                        })}
                      </button>
                      <button
                        type="button"
                        className="git-stash-item-btn"
                        disabled={busy}
                        onClick={() => setConfirmDrop(null)}
                      >
                        {t("common.cancel", { defaultValue: "取消" })}
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="git-stash-item-btn"
                        disabled={busy}
                        onClick={() => void handleOpenDiff(entry)}
                      >
                        <Eye size={11} strokeWidth={1.8} aria-hidden="true" />
                        {t("git.stashViewDiff", { defaultValue: "查看" })}
                      </button>
                      <button
                        type="button"
                        className="git-stash-item-btn"
                        disabled={busy}
                        onClick={() => handleApply(entry)}
                      >
                        {isApplying ? (
                          <Loader2
                            size={11}
                            className="spin"
                            aria-hidden="true"
                          />
                        ) : null}
                        {t("git.stashApply", { defaultValue: "应用" })}
                      </button>
                      <button
                        type="button"
                        className="git-stash-item-btn"
                        disabled={busy}
                        onClick={() => handlePop(entry)}
                      >
                        {isPopping ? (
                          <Loader2
                            size={11}
                            className="spin"
                            aria-hidden="true"
                          />
                        ) : null}
                        {t("git.stashPop", { defaultValue: "弹出" })}
                      </button>
                      <button
                        type="button"
                        className="git-stash-item-btn is-danger"
                        disabled={busy}
                        onClick={() => setConfirmDrop(entry.index)}
                      >
                        <Trash2
                          size={11}
                          strokeWidth={1.8}
                          aria-hidden="true"
                        />
                        {t("git.stashDrop", { defaultValue: "删除" })}
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {diffTarget
        ? createPortal(
            <div
              className="git-stash-modal-overlay"
              data-esc-panel
              onMouseDown={(event) => {
                if (event.target === event.currentTarget) closeDiff();
              }}
            >
              <div
                className="git-stash-modal"
                ref={diffDialogRef}
                tabIndex={-1}
                role="dialog"
                aria-modal="true"
                aria-label={t("git.stashDiffTitle", {
                  defaultValue: "Stash 差异",
                })}
              >
                <div className="git-stash-modal-header">
                  <div
                    className="git-stash-modal-title"
                    title={diffTarget.message}
                  >
                    <span>
                      {t("git.stashDiffTitle", { defaultValue: "Stash 差异" })}
                    </span>
                    <span className="git-stash-modal-ref">
                      {diffTarget.refName || `stash@{${diffTarget.index}}`}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="git-stash-icon-btn"
                    aria-label={t("common.close", { defaultValue: "关闭" })}
                    title={t("common.close", { defaultValue: "关闭" })}
                    onClick={closeDiff}
                  >
                    <X size={14} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                </div>
                <div className="git-stash-modal-body">{renderDiffBody()}</div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </section>
  );
}
