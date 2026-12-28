import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { GitBranch, GitCompare, Loader2, X } from "lucide-react";
import type {
  GitBranch as GitBranchInfo,
  GitCommitFile,
  GitDiffResult,
} from "../../../../preload";
import { useI18n } from "../../../i18n";
import { GitDiffView } from "../../common/GitDiffView";
import "./CompareDialog.css";

type CompareDialogProps = {
  open: boolean;
  repoPath: string;
  base?: string;
  head?: string;
  onClose: () => void;
};

const statusClass = (status: string): string => {
  if (status.startsWith("A")) return "is-add";
  if (status.startsWith("D")) return "is-delete";
  if (status.startsWith("R") || status.startsWith("C")) return "is-rename";
  return "is-modify";
};

/** 提交 / 引用对比对话框：比较文件列表 + 单文件差异。 */
export function CompareDialog({
  open,
  repoPath,
  base,
  head,
  onClose,
}: CompareDialogProps): React.JSX.Element | null {
  const { t } = useI18n();
  const [baseInput, setBaseInput] = useState("");
  const [headInput, setHeadInput] = useState("HEAD");
  const [showBranches, setShowBranches] = useState(false);
  const [branches, setBranches] = useState<GitBranchInfo[]>([]);
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [branchesError, setBranchesError] = useState<string | null>(null);
  const [files, setFiles] = useState<GitCommitFile[]>([]);
  const [compared, setCompared] = useState<{
    base: string;
    head: string;
  } | null>(null);
  const [comparing, setComparing] = useState(false);
  const [compareError, setCompareError] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [diff, setDiff] = useState<GitDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);

  const compareSeq = useRef(0);
  const diffSeq = useRef(0);
  const branchSeq = useRef(0);

  useEffect(() => {
    if (!open) {
      compareSeq.current += 1;
      diffSeq.current += 1;
      branchSeq.current += 1;
      return;
    }
    compareSeq.current += 1;
    diffSeq.current += 1;
    branchSeq.current += 1;
    setBaseInput(base ?? "");
    setHeadInput(head ?? "HEAD");
    setShowBranches(false);
    setBranches([]);
    setBranchesLoading(false);
    setBranchesError(null);
    setFiles([]);
    setCompared(null);
    setComparing(false);
    setCompareError(null);
    setSelectedPath(null);
    setDiff(null);
    setDiffLoading(false);
    setDiffError(null);
  }, [open, repoPath, base, head]);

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

  const handleCompare = async (): Promise<void> => {
    const baseRef = baseInput.trim();
    const headRef = headInput.trim();
    if (!baseRef || !headRef) {
      setCompareError(
        t("git.compareRefsRequired", {
          defaultValue: "请填写 base 与 head ref",
        }),
      );
      return;
    }
    const seq = ++compareSeq.current;
    diffSeq.current += 1;
    setComparing(true);
    setCompareError(null);
    setFiles([]);
    setCompared(null);
    setSelectedPath(null);
    setDiff(null);
    setDiffLoading(false);
    setDiffError(null);
    try {
      const list = await window.snow.gitCompareRefs(repoPath, baseRef, headRef);
      if (seq !== compareSeq.current) return;
      setCompared({ base: baseRef, head: headRef });
      setFiles(list);
    } catch (cause) {
      if (seq !== compareSeq.current) return;
      setCompareError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (seq === compareSeq.current) setComparing(false);
    }
  };

  const handleToggleBranches = async (): Promise<void> => {
    if (showBranches) {
      setShowBranches(false);
      return;
    }
    const seq = ++branchSeq.current;
    setShowBranches(true);
    setBranchesLoading(true);
    setBranchesError(null);
    try {
      const list = await window.snow.gitBranches(repoPath);
      if (seq !== branchSeq.current) return;
      setBranches(list.filter((branch) => !branch.isRemote));
    } catch (cause) {
      if (seq !== branchSeq.current) return;
      setBranchesError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (seq === branchSeq.current) setBranchesLoading(false);
    }
  };

  const handleSelectFile = async (file: GitCommitFile): Promise<void> => {
    if (!compared) return;
    const seq = ++diffSeq.current;
    setSelectedPath(file.path);
    setDiffLoading(true);
    setDiffError(null);
    setDiff(null);
    try {
      const result = await window.snow.gitCompareFileDiff(
        repoPath,
        compared.base,
        compared.head,
        file.path,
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
        <div className="git-compare-diff-state">
          <Loader2 size={14} className="spin" />
          <span>
            {t("git.compareDiffLoading", { defaultValue: "正在加载差异…" })}
          </span>
        </div>
      );
    }
    if (diffError) {
      return (
        <div className="git-compare-error" role="alert">
          {diffError}
        </div>
      );
    }
    if (!diff) {
      return (
        <div className="git-compare-diff-state">
          {t("git.comparePickFile", { defaultValue: "选择文件查看差异" })}
        </div>
      );
    }
    if (diff.error) {
      return (
        <div className="git-compare-error" role="alert">
          {diff.error}
        </div>
      );
    }
    if (diff.isBinary) {
      return (
        <div className="git-compare-diff-state">
          {t("git.compareBinary", {
            defaultValue: "二进制文件，无法显示文本差异",
          })}
        </div>
      );
    }
    if (!diff.content.trim()) {
      return (
        <div className="git-compare-diff-state">
          {t("git.compareNoDiff", { defaultValue: "没有差异" })}
        </div>
      );
    }
    return <GitDiffView fileName={selectedPath ?? ""} patch={diff.content} />;
  };

  return createPortal(
    <div
      className="git-compare-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="git-compare-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t("git.compareTitle", { defaultValue: "提交对比" })}
      >
        <div className="git-compare-header">
          <div className="git-compare-title">
            <GitCompare size={15} />
            <span>{t("git.compareTitle", { defaultValue: "提交对比" })}</span>
          </div>
          <button
            type="button"
            className="git-compare-close"
            aria-label={t("git.compareClose", { defaultValue: "关闭" })}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
        <div className="git-compare-body">
          <div className="git-compare-form">
            <label className="git-compare-field">
              <span className="git-compare-field-label">Base</span>
              <input
                type="text"
                className="git-compare-input"
                value={baseInput}
                disabled={comparing}
                placeholder={t("git.compareBasePlaceholder", {
                  defaultValue: "例如 main 或提交 hash",
                })}
                onChange={(event) => {
                  setBaseInput(event.target.value);
                  setShowBranches(false);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void handleCompare();
                  }
                }}
              />
            </label>
            <label className="git-compare-field">
              <span className="git-compare-field-label">Head</span>
              <input
                type="text"
                className="git-compare-input"
                value={headInput}
                disabled={comparing}
                placeholder={t("git.compareHeadPlaceholder", {
                  defaultValue: "例如 HEAD 或分支名",
                })}
                onChange={(event) => setHeadInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void handleCompare();
                  }
                }}
              />
            </label>
            <div className="git-compare-form-actions">
              <button
                type="button"
                className="git-compare-btn primary"
                onClick={() => void handleCompare()}
                disabled={comparing}
              >
                {comparing ? <Loader2 size={14} className="spin" /> : null}
                {t("git.compareRun", { defaultValue: "比较" })}
              </button>
              <button
                type="button"
                className="git-compare-btn"
                onClick={() => void handleToggleBranches()}
                disabled={branchesLoading}
              >
                <GitBranch size={13} />
                {t("git.comparePickBranch", { defaultValue: "选择本地分支" })}
              </button>
            </div>
          </div>
          {showBranches ? (
            <div className="git-compare-branches">
              {branchesLoading ? (
                <div className="git-compare-branches-state">
                  <Loader2 size={13} className="spin" />
                  <span>
                    {t("git.compareBranchesLoading", {
                      defaultValue: "正在加载分支…",
                    })}
                  </span>
                </div>
              ) : branchesError ? (
                <div className="git-compare-error" role="alert">
                  {branchesError}
                </div>
              ) : branches.length === 0 ? (
                <div className="git-compare-branches-state">
                  {t("git.compareNoBranches", {
                    defaultValue: "没有本地分支",
                  })}
                </div>
              ) : (
                branches.map((branch) => (
                  <button
                    key={branch.name}
                    type="button"
                    className={`git-compare-branch${
                      baseInput === branch.name ? " is-active" : ""
                    }`}
                    onClick={() => {
                      setBaseInput(branch.name);
                      setShowBranches(false);
                    }}
                  >
                    <GitBranch size={12} />
                    <span className="git-compare-branch-name">
                      {branch.name}
                    </span>
                    {branch.isCurrent ? (
                      <span className="git-compare-branch-tag">
                        {t("git.compareCurrentBranch", {
                          defaultValue: "当前",
                        })}
                      </span>
                    ) : null}
                  </button>
                ))
              )}
            </div>
          ) : null}
          {compareError ? (
            <div className="git-compare-error" role="alert">
              {compareError}
            </div>
          ) : null}
          {compared ? (
            <div className="git-compare-result">
              <div className="git-compare-files">
                <div className="git-compare-files-head">
                  {t("git.compareFiles", {
                    defaultValue: "差异文件（{{count}}）",
                    values: { count: files.length },
                  })}
                </div>
                {files.length === 0 ? (
                  <div className="git-compare-empty">
                    {t("git.compareEmpty", {
                      defaultValue: "两个 ref 之间没有差异文件",
                    })}
                  </div>
                ) : (
                  <div className="git-compare-file-list">
                    {files.map((file) => (
                      <button
                        key={`${file.status}:${file.path}`}
                        type="button"
                        className={`git-compare-file${
                          selectedPath === file.path ? " is-active" : ""
                        }`}
                        title={file.path}
                        onClick={() => void handleSelectFile(file)}
                      >
                        <span
                          className={`git-compare-file-status ${statusClass(
                            file.status,
                          )}`}
                        >
                          {file.status}
                        </span>
                        <span className="git-compare-file-path">
                          {file.path}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div className="git-compare-diff">
                <div
                  className="git-compare-diff-head"
                  title={selectedPath ?? ""}
                >
                  {selectedPath ??
                    t("git.comparePickFile", {
                      defaultValue: "选择文件查看差异",
                    })}
                </div>
                <div className="git-compare-diff-body">{renderDiffBody()}</div>
              </div>
            </div>
          ) : (
            <div className="git-compare-placeholder">
              {comparing ? (
                <>
                  <Loader2 size={14} className="spin" />
                  <span>
                    {t("git.compareComparing", {
                      defaultValue: "正在比较…",
                    })}
                  </span>
                </>
              ) : (
                <span>
                  {t("git.comparePlaceholder", {
                    defaultValue: "输入 base 与 head 后点击「比较」查看差异",
                  })}
                </span>
              )}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
