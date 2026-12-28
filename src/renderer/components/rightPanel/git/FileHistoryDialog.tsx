import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FileClock, Loader2, X } from "lucide-react";
import type { GitDiffResult, GitLogEntry } from "../../../../preload";
import { useI18n } from "../../../i18n";
import { GitDiffView } from "../../common/GitDiffView";
import { formatDate } from "./gitGraphUtils";
import "./FileHistoryDialog.css";

type FileHistoryDialogProps = {
  open: boolean;
  repoPath: string;
  path: string;
  onClose: () => void;
};

const COMMIT_PAGE_SIZE = 30;

/** 文件历史对话框：分页提交列表 + 单提交文件差异。 */
export function FileHistoryDialog({
  open,
  repoPath,
  path,
  onClose,
}: FileHistoryDialogProps): React.JSX.Element | null {
  const { t } = useI18n();
  const [commits, setCommits] = useState<GitLogEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [selectedHash, setSelectedHash] = useState<string | null>(null);
  const [diff, setDiff] = useState<GitDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);

  const pageSeq = useRef(0);
  const diffSeq = useRef(0);

  useEffect(() => {
    if (!open) {
      pageSeq.current += 1;
      diffSeq.current += 1;
      return;
    }
    let cancelled = false;
    pageSeq.current += 1;
    diffSeq.current += 1;
    setCommits([]);
    setLoading(true);
    setLoadError(null);
    setHasMore(false);
    setLoadingMore(false);
    setMoreError(null);
    setSelectedHash(null);
    setDiff(null);
    setDiffLoading(false);
    setDiffError(null);
    window.snow
      .gitFileHistory(repoPath, path, 0, COMMIT_PAGE_SIZE)
      .then((list) => {
        if (cancelled) return;
        setCommits(list);
        setHasMore(list.length === COMMIT_PAGE_SIZE);
      })
      .catch((cause) => {
        if (cancelled) return;
        setLoadError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, repoPath, path]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const handleLoadMore = async (): Promise<void> => {
    if (loading || loadingMore) return;
    const seq = pageSeq.current;
    const skip = commits.length;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const list = await window.snow.gitFileHistory(
        repoPath,
        path,
        skip,
        COMMIT_PAGE_SIZE,
      );
      if (seq !== pageSeq.current) return;
      setCommits((prev) => {
        const seen = new Set(prev.map((entry) => entry.hash));
        return [...prev, ...list.filter((entry) => !seen.has(entry.hash))];
      });
      setHasMore(list.length === COMMIT_PAGE_SIZE);
    } catch (cause) {
      if (seq !== pageSeq.current) return;
      setMoreError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (seq === pageSeq.current) setLoadingMore(false);
    }
  };

  const handleSelectCommit = async (commit: GitLogEntry): Promise<void> => {
    const seq = ++diffSeq.current;
    setSelectedHash(commit.hash);
    setDiffLoading(true);
    setDiffError(null);
    setDiff(null);
    try {
      const result = await window.snow.gitCommitFileDiff(
        repoPath,
        commit.hash,
        path,
      );
      if (seq !== diffSeq.current) return;
      setDiff(result);
    } catch (cause) {
      if (seq !== diffSeq.current) return;
      setDiffError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (seq === diffSeq.current) setDiffLoading(false);
    }
  };

  const renderDiffBody = (): React.JSX.Element => {
    if (diffLoading) {
      return (
        <div className="git-file-history-diff-state">
          <Loader2 size={14} className="spin" />
          <span>
            {t("git.fileHistoryDiffLoading", {
              defaultValue: "正在加载差异…",
            })}
          </span>
        </div>
      );
    }
    if (diffError) {
      return (
        <div className="git-file-history-error" role="alert">
          {diffError}
        </div>
      );
    }
    if (!diff) {
      return (
        <div className="git-file-history-diff-state">
          {t("git.fileHistoryPickCommit", {
            defaultValue: "选择提交查看该文件的差异",
          })}
        </div>
      );
    }
    if (diff.error) {
      return (
        <div className="git-file-history-error" role="alert">
          {diff.error}
        </div>
      );
    }
    if (diff.isBinary) {
      return (
        <div className="git-file-history-diff-state">
          {t("git.fileHistoryBinary", {
            defaultValue: "二进制文件，无法显示文本差异",
          })}
        </div>
      );
    }
    if (!diff.content.trim()) {
      return (
        <div className="git-file-history-diff-state">
          {t("git.fileHistoryNoDiff", { defaultValue: "没有差异" })}
        </div>
      );
    }
    return <GitDiffView fileName={path} patch={diff.content} />;
  };

  return createPortal(
    <div
      className="git-file-history-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="git-file-history-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t("git.fileHistoryTitle", { defaultValue: "文件历史" })}
      >
        <div className="git-file-history-header">
          <div className="git-file-history-title">
            <FileClock size={15} />
            <span className="git-file-history-title-text">
              {t("git.fileHistoryTitle", { defaultValue: "文件历史" })}
            </span>
            <span className="git-file-history-path" title={path}>
              {path}
            </span>
          </div>
          <button
            type="button"
            className="git-file-history-close"
            aria-label={t("git.fileHistoryClose", { defaultValue: "关闭" })}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
        <div className="git-file-history-body">
          {loading ? (
            <div className="git-file-history-state">
              <Loader2 size={15} className="spin" />
              <span>
                {t("git.fileHistoryLoading", {
                  defaultValue: "正在加载文件历史…",
                })}
              </span>
            </div>
          ) : loadError ? (
            <div className="git-file-history-error" role="alert">
              {loadError}
            </div>
          ) : commits.length === 0 ? (
            <div className="git-file-history-state">
              {t("git.fileHistoryEmpty", {
                defaultValue: "该文件没有提交历史",
              })}
            </div>
          ) : (
            <>
              <div className="git-file-history-list">
                {commits.map((commit) => (
                  <button
                    key={commit.hash}
                    type="button"
                    className={`git-file-history-row${
                      selectedHash === commit.hash ? " is-active" : ""
                    }`}
                    onClick={() => void handleSelectCommit(commit)}
                  >
                    <div className="git-file-history-row-top">
                      <span className="git-file-history-hash">
                        {commit.shortHash}
                      </span>
                      <span
                        className="git-file-history-message"
                        title={commit.message}
                      >
                        {commit.message}
                      </span>
                    </div>
                    <div className="git-file-history-row-meta">
                      <span className="git-file-history-author">
                        {commit.author}
                      </span>
                      <span>{formatDate(commit.date)}</span>
                    </div>
                  </button>
                ))}
              </div>
              {moreError ? (
                <div className="git-file-history-error" role="alert">
                  {moreError}
                </div>
              ) : null}
              {hasMore ? (
                <button
                  type="button"
                  className="git-file-history-more"
                  onClick={() => void handleLoadMore()}
                  disabled={loadingMore}
                >
                  {loadingMore ? <Loader2 size={13} className="spin" /> : null}
                  {t("git.fileHistoryLoadMore", { defaultValue: "加载更多" })}
                </button>
              ) : null}
              <div className="git-file-history-diff">
                <div className="git-file-history-diff-head" title={path}>
                  {selectedHash ?? path}
                </div>
                <div className="git-file-history-diff-body">
                  {renderDiffBody()}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
