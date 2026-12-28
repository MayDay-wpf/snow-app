import {
  ExternalLink,
  GitPullRequest,
  RefreshCw,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  GitCiStatus,
  GitPrCreateResult,
  GitPullRequestInfo,
} from "../../../../preload";
import { tGlobal, useI18n } from "../../../i18n";
import "./PrPanelDialog.css";

export type PrPanelDialogProps = {
  open: boolean;
  repoPath: string;
  branch: string;
  headHash?: string | null;
  onClose: () => void;
};

type MergeMethod = "merge" | "squash" | "rebase";

const toErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const isOpenState = (state: string): boolean => {
  const normalized = state.toLowerCase();
  return normalized === "open" || normalized === "opened";
};

const stateTone = (state: string): "open" | "merged" | "closed" | "neutral" => {
  const normalized = state.toLowerCase();
  if (normalized === "open" || normalized === "opened") return "open";
  if (normalized === "merged") return "merged";
  if (normalized === "closed") return "closed";
  return "neutral";
};

const CI_LABELS: Record<
  GitCiStatus["state"],
  { key: string; defaultValue: string }
> = {
  success: { key: "git.ciStatusSuccess", defaultValue: "通过" },
  failure: { key: "git.ciStatusFailure", defaultValue: "失败" },
  pending: { key: "git.ciStatusPending", defaultValue: "进行中" },
  error: { key: "git.ciStatusError", defaultValue: "错误" },
  none: { key: "git.ciStatusNone", defaultValue: "无" },
};

/** PR / CI 面板：当前分支 PR、打开列表、合并与创建表单、AI 生成描述。 */
export function PrPanelDialog({
  open,
  repoPath,
  branch,
  headHash,
  onClose,
}: PrPanelDialogProps): React.JSX.Element | null {
  const { t } = useI18n();
  const titleId = useId();
  const bodyId = useId();
  const baseId = useId();

  const [list, setList] = useState<GitPullRequestInfo[]>([]);
  const [currentPr, setCurrentPr] = useState<GitPullRequestInfo | null>(null);
  const [ciStatus, setCiStatus] = useState<GitCiStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [mergeMethod, setMergeMethod] = useState<MergeMethod>("merge");
  const [mergingNumber, setMergingNumber] = useState<number | null>(null);

  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [base, setBase] = useState("main");
  const [draft, setDraft] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [createResult, setCreateResult] = useState<GitPrCreateResult | null>(
    null,
  );

  const [aiRunning, setAiRunning] = useState(false);
  const [aiText, setAiText] = useState("");
  const [aiError, setAiError] = useState<string | null>(null);
  const aiStreamRef = useRef<string | null>(null);
  const aiAbortedRef = useRef<string | null>(null);
  const aiTextRef = useRef("");
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadData = useCallback(async (): Promise<void> => {
    setLoading(true);
    setLoadError(null);
    const errors: string[] = [];

    const requests: Promise<void>[] = [
      window.snow
        .gitPrList(repoPath, "open")
        .then((result) => {
          if (mountedRef.current) setList(result.items);
          if (result.error) errors.push(result.error);
        })
        .catch((err: unknown) => {
          if (mountedRef.current) setList([]);
          errors.push(toErrorMessage(err));
        }),
      window.snow
        .gitPrForBranch(repoPath, branch)
        .then((result) => {
          if (mountedRef.current) setCurrentPr(result.pr);
          if (result.error) errors.push(result.error);
        })
        .catch((err: unknown) => {
          if (mountedRef.current) setCurrentPr(null);
          errors.push(toErrorMessage(err));
        }),
    ];

    if (headHash) {
      const ref = headHash;
      requests.push(
        window.snow
          .gitCiStatus(repoPath, [ref])
          .then((statuses) => {
            if (mountedRef.current) setCiStatus(statuses[ref] ?? null);
          })
          .catch((err: unknown) => {
            if (mountedRef.current) {
              setCiStatus({
                state: "error",
                description: toErrorMessage(err),
                url: null,
              });
            }
          }),
      );
    } else if (mountedRef.current) {
      setCiStatus(null);
    }

    await Promise.all(requests);
    if (!mountedRef.current) return;
    const unique = Array.from(new Set(errors.filter(Boolean)));
    setLoadError(unique.length > 0 ? unique.join("\n") : null);
    setLoading(false);
  }, [repoPath, branch, headHash]);

  // 打开或仓库/分支变化时重置表单与 AI 状态，关闭时中止 AI 流
  useEffect(() => {
    if (!open) return undefined;
    setList([]);
    setCurrentPr(null);
    setCiStatus(null);
    setLoadError(null);
    setNotice(null);
    setActionError(null);
    setMergeMethod("merge");
    setTitle("");
    setBody("");
    setBase("main");
    setDraft(false);
    setCreateError(null);
    setCreateResult(null);
    setAiRunning(false);
    setAiText("");
    setAiError(null);
    aiTextRef.current = "";
    aiStreamRef.current = null;

    return () => {
      const streamId = aiStreamRef.current;
      if (streamId) {
        aiAbortedRef.current = streamId;
        aiStreamRef.current = null;
        void window.snow.abortGitAiAssist(streamId);
      }
    };
  }, [open, repoPath, branch]);

  useEffect(() => {
    if (!open) return;
    void loadData();
  }, [open, loadData]);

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

  const handleOverlayMouseDown = useCallback(
    (event: React.MouseEvent<HTMLDivElement>): void => {
      if (event.target === event.currentTarget) {
        onClose();
      }
    },
    [onClose],
  );

  const openExternal = useCallback((url: string): void => {
    if (url) {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  }, []);

  const handleMerge = useCallback(
    async (number: number): Promise<void> => {
      if (mergingNumber !== null) return;
      setMergingNumber(number);
      setActionError(null);
      setNotice(null);
      try {
        const result = await window.snow.gitPrMerge(
          repoPath,
          number,
          mergeMethod,
        );
        if (!result.success) {
          setActionError(
            result.message ||
              t("git.prMergeFailed", { defaultValue: "合并失败" }),
          );
          return;
        }
        setNotice(
          t("git.prMerged", {
            defaultValue: "已合并 #{{number}}",
            values: { number },
          }),
        );
        await loadData();
      } catch (err: unknown) {
        setActionError(toErrorMessage(err));
      } finally {
        if (mountedRef.current) setMergingNumber(null);
      }
    },
    [mergingNumber, mergeMethod, repoPath, loadData, t],
  );

  const handleCreate = useCallback(async (): Promise<void> => {
    if (creating) return;
    const trimmedTitle = title.trim();
    const trimmedBase = base.trim();
    const trimmedBranch = branch.trim();
    if (!trimmedTitle) {
      setCreateError(
        t("git.prTitleRequired", { defaultValue: "请输入 PR 标题" }),
      );
      return;
    }
    if (!trimmedBase) {
      setCreateError(
        t("git.prBaseRequired", { defaultValue: "请输入目标分支" }),
      );
      return;
    }
    if (!trimmedBranch) {
      setCreateError(
        t("git.prBranchRequired", { defaultValue: "当前分支不可用" }),
      );
      return;
    }
    setCreating(true);
    setCreateError(null);
    setCreateResult(null);
    try {
      const result = await window.snow.gitPrCreate(repoPath, {
        title: trimmedTitle,
        body,
        head: trimmedBranch,
        base: trimmedBase,
        draft,
      });
      if (!result.success) {
        setCreateError(
          result.message ||
            t("git.prCreateFailed", { defaultValue: "创建 PR 失败" }),
        );
        return;
      }
      setCreateResult(result);
      setNotice(t("git.prCreateSuccess", { defaultValue: "PR 已创建" }));
      await loadData();
    } catch (err: unknown) {
      setCreateError(toErrorMessage(err));
    } finally {
      if (mountedRef.current) setCreating(false);
    }
  }, [creating, title, base, branch, body, draft, repoPath, loadData, t]);

  const handleStopAi = useCallback((): void => {
    const streamId = aiStreamRef.current;
    if (!streamId) return;
    aiAbortedRef.current = streamId;
    void window.snow.abortGitAiAssist(streamId);
    aiStreamRef.current = null;
    setAiRunning(false);
  }, []);

  const handleGenerateDescription = useCallback((): void => {
    if (aiRunning) return;
    const streamId = `ai-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const baseRef = base.trim() || "main";
    aiStreamRef.current = streamId;
    aiAbortedRef.current = null;
    aiTextRef.current = "";
    setAiText("");
    setAiError(null);
    setAiRunning(true);

    // 第一行作标题、其余作正文；仅在对应字段为空时填入
    const applyGenerated = (raw: string): void => {
      const cleaned = raw.trim();
      if (!cleaned) return;
      const newlineIndex = cleaned.indexOf("\n");
      const firstLine = (
        newlineIndex >= 0 ? cleaned.slice(0, newlineIndex) : cleaned
      ).trim();
      const rest =
        newlineIndex >= 0
          ? cleaned
              .slice(newlineIndex + 1)
              .replace(/^\s*\n/, "")
              .trim()
          : "";
      if (firstLine) {
        setTitle((prev) => (prev.trim() ? prev : firstLine));
      }
      if (rest) {
        setBody((prev) => (prev.trim() ? prev : rest));
      }
    };

    window.snow
      .gitAiAssist(repoPath, "pr_description", baseRef, streamId, (chunk) => {
        if (aiAbortedRef.current === streamId) return;
        if (chunk.contentDelta) {
          aiTextRef.current += chunk.contentDelta;
          setAiText(aiTextRef.current);
        }
      })
      .then((result) => {
        if (aiAbortedRef.current === streamId) return;
        if (result.status === "error") {
          setAiError(
            result.failureReason ||
              result.content ||
              tGlobal("git.prAiFailed", { defaultValue: "AI 生成失败" }),
          );
          return;
        }
        const finalText = result.content || aiTextRef.current;
        if (finalText) {
          setAiText(finalText);
          applyGenerated(finalText);
        }
      })
      .catch((err: unknown) => {
        if (aiAbortedRef.current === streamId) return;
        setAiError(toErrorMessage(err));
      })
      .finally(() => {
        if (aiStreamRef.current === streamId) {
          aiStreamRef.current = null;
          if (mountedRef.current) setAiRunning(false);
        }
      });
  }, [aiRunning, base, repoPath]);

  const stateLabel = useCallback(
    (state: string): string => {
      const normalized = state.toLowerCase();
      if (normalized === "open" || normalized === "opened") {
        return t("git.prStateOpen", { defaultValue: "打开" });
      }
      if (normalized === "merged") {
        return t("git.prStateMerged", { defaultValue: "已合并" });
      }
      if (normalized === "closed") {
        return t("git.prStateClosed", { defaultValue: "已关闭" });
      }
      return state || "—";
    },
    [t],
  );

  const renderPrActions = (pr: GitPullRequestInfo): React.JSX.Element => (
    <div className="pr-panel-item-actions">
      <button
        className="pr-panel-btn secondary"
        disabled={!pr.url}
        onClick={() => openExternal(pr.url)}
        type="button"
      >
        <ExternalLink size={13} strokeWidth={1.8} />
        {t("git.prOpenLink", { defaultValue: "打开" })}
      </button>
      {isOpenState(pr.state) && (
        <button
          className="pr-panel-btn primary"
          disabled={mergingNumber !== null}
          onClick={() => void handleMerge(pr.number)}
          type="button"
        >
          {mergingNumber === pr.number
            ? t("git.prMerging", { defaultValue: "合并中..." })
            : t("git.prMerge", { defaultValue: "合并" })}
        </button>
      )}
    </div>
  );

  const ciLabel = ciStatus ? CI_LABELS[ciStatus.state] : null;

  if (!open) return null;

  return createPortal(
    <div
      className="pr-panel-overlay"
      data-esc-panel
      onMouseDown={handleOverlayMouseDown}
    >
      <div
        aria-label={t("git.prPanelTitle", { defaultValue: "PR 面板" })}
        aria-modal="true"
        className="pr-panel-dialog"
        role="dialog"
      >
        <div className="pr-panel-header">
          <div className="pr-panel-header-title">
            <GitPullRequest aria-hidden="true" size={15} strokeWidth={1.8} />
            <strong>
              {t("git.prPanelTitle", { defaultValue: "PR 面板" })}
            </strong>
            <span className="pr-panel-branch" title={branch}>
              {branch}
            </span>
            {ciStatus && ciLabel && (
              <span
                className={`pr-panel-ci pr-panel-ci-${ciStatus.state}`}
                title={ciStatus.description ?? undefined}
              >
                {t("git.prCiLabel", { defaultValue: "CI" })}:{" "}
                {t(ciLabel.key, { defaultValue: ciLabel.defaultValue })}
              </span>
            )}
          </div>
          <div className="pr-panel-header-actions">
            <button
              aria-label={t("git.prRefresh", { defaultValue: "刷新" })}
              className="pr-panel-icon-btn"
              disabled={loading}
              onClick={() => void loadData()}
              title={t("git.prRefresh", { defaultValue: "刷新" })}
              type="button"
            >
              <RefreshCw size={14} strokeWidth={1.8} />
            </button>
            <button
              aria-label={t("git.prClose", { defaultValue: "关闭" })}
              className="pr-panel-icon-btn"
              onClick={onClose}
              title={t("git.prClose", { defaultValue: "关闭" })}
              type="button"
            >
              <X size={16} strokeWidth={1.9} />
            </button>
          </div>
        </div>

        <div className="pr-panel-body">
          {loading && (
            <p className="pr-panel-loading">
              {t("git.prLoading", { defaultValue: "加载中..." })}
            </p>
          )}
          {loadError && (
            <p className="pr-panel-error" role="alert">
              {loadError}
            </p>
          )}
          {actionError && (
            <p className="pr-panel-error" role="alert">
              {actionError}
            </p>
          )}
          {notice && <p className="pr-panel-notice">{notice}</p>}

          {currentPr && (
            <section className="pr-panel-current">
              <span className="pr-panel-current-label">
                {t("git.prCurrentBranch", { defaultValue: "当前分支 PR" })}
              </span>
              <div className="pr-panel-current-head">
                <span className="pr-panel-pr-number">#{currentPr.number}</span>
                <span className="pr-panel-pr-title" title={currentPr.title}>
                  {currentPr.title}
                </span>
                <span
                  className={`pr-panel-state pr-panel-state-${stateTone(currentPr.state)}`}
                >
                  {stateLabel(currentPr.state)}
                </span>
                {currentPr.isDraft && (
                  <span className="pr-panel-draft">
                    {t("git.prDraftBadge", { defaultValue: "草稿" })}
                  </span>
                )}
              </div>
              <div className="pr-panel-item-meta">
                <span className="pr-panel-pr-author">{currentPr.author}</span>
                <span className="pr-panel-pr-refs">
                  {`${currentPr.headRef} → ${currentPr.baseRef}`}
                </span>
                {renderPrActions(currentPr)}
              </div>
            </section>
          )}

          <section className="pr-panel-list-section">
            <div className="pr-panel-list-head">
              <h4 className="pr-panel-section-title">
                {t("git.prListTitle", { defaultValue: "打开的 PR" })}
              </h4>
              <label className="pr-panel-merge-method">
                <span>
                  {t("git.prMergeMethod", { defaultValue: "合并方式" })}
                </span>
                <select
                  className="pr-panel-select"
                  onChange={(event) =>
                    setMergeMethod(event.target.value as MergeMethod)
                  }
                  value={mergeMethod}
                >
                  <option value="merge">merge</option>
                  <option value="squash">squash</option>
                  <option value="rebase">rebase</option>
                </select>
              </label>
            </div>
            {!loading && list.length === 0 ? (
              <p className="pr-panel-hint">
                {t("git.prListEmpty", { defaultValue: "没有打开的 PR" })}
              </p>
            ) : (
              <ul className="pr-panel-list">
                {list.map((pr) => (
                  <li
                    className="pr-panel-item"
                    key={`${pr.provider}-${pr.number}`}
                  >
                    <div className="pr-panel-item-main">
                      <span className="pr-panel-pr-number">#{pr.number}</span>
                      <span className="pr-panel-pr-title" title={pr.title}>
                        {pr.title}
                      </span>
                      <span
                        className={`pr-panel-state pr-panel-state-${stateTone(pr.state)}`}
                      >
                        {stateLabel(pr.state)}
                      </span>
                      {pr.isDraft && (
                        <span className="pr-panel-draft">
                          {t("git.prDraftBadge", { defaultValue: "草稿" })}
                        </span>
                      )}
                    </div>
                    <div className="pr-panel-item-meta">
                      <span className="pr-panel-pr-author">{pr.author}</span>
                      <span className="pr-panel-pr-refs">
                        {`${pr.headRef} → ${pr.baseRef}`}
                      </span>
                      {renderPrActions(pr)}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="pr-panel-create">
            <h4 className="pr-panel-section-title">
              {t("git.prCreateTitle", { defaultValue: "创建 PR" })}
            </h4>
            <div className="pr-panel-field">
              <label htmlFor={titleId}>
                {t("git.prTitleLabel", { defaultValue: "标题" })}
              </label>
              <input
                className="pr-panel-input"
                id={titleId}
                onChange={(event) => setTitle(event.target.value)}
                placeholder={t("git.prTitlePlaceholder", {
                  defaultValue: "PR 标题",
                })}
                value={title}
              />
            </div>
            <div className="pr-panel-field">
              <label htmlFor={bodyId}>
                {t("git.prBodyLabel", { defaultValue: "描述" })}
              </label>
              <textarea
                className="pr-panel-textarea"
                id={bodyId}
                onChange={(event) => setBody(event.target.value)}
                placeholder={t("git.prBodyPlaceholder", {
                  defaultValue: "PR 描述",
                })}
                rows={5}
                value={body}
              />
            </div>
            <div className="pr-panel-field-row">
              <div className="pr-panel-field">
                <span className="pr-panel-field-label">
                  {t("git.prHeadLabel", { defaultValue: "源分支" })}
                </span>
                <span className="pr-panel-readonly" title={branch}>
                  {branch}
                </span>
              </div>
              <div className="pr-panel-field">
                <label htmlFor={baseId}>
                  {t("git.prBaseLabel", { defaultValue: "目标分支" })}
                </label>
                <input
                  className="pr-panel-input"
                  id={baseId}
                  onChange={(event) => setBase(event.target.value)}
                  value={base}
                />
              </div>
            </div>
            <label className="pr-panel-checkbox">
              <input
                checked={draft}
                onChange={(event) => setDraft(event.target.checked)}
                type="checkbox"
              />
              <span>
                {t("git.prDraftLabel", { defaultValue: "创建为草稿" })}
              </span>
            </label>

            <div className="pr-panel-ai-row">
              <button
                className="pr-panel-btn secondary"
                disabled={aiRunning}
                onClick={handleGenerateDescription}
                type="button"
              >
                <Sparkles size={13} strokeWidth={1.8} />
                {aiRunning
                  ? t("git.prAiGenerating", { defaultValue: "AI 生成中..." })
                  : t("git.prAiGenerate", { defaultValue: "AI 生成描述" })}
              </button>
              {aiRunning && (
                <button
                  className="pr-panel-btn secondary"
                  onClick={handleStopAi}
                  type="button"
                >
                  <Square size={12} strokeWidth={1.8} />
                  {t("git.aiAssistStop", { defaultValue: "停止" })}
                </button>
              )}
            </div>
            {(aiText || aiError) && (
              <div className="pr-panel-ai-preview">
                {aiError ? (
                  <p className="pr-panel-error" role="alert">
                    {aiError}
                  </p>
                ) : (
                  <pre className="pr-panel-ai-text">{aiText}</pre>
                )}
              </div>
            )}

            {createError && (
              <p className="pr-panel-error" role="alert">
                {createError}
              </p>
            )}
            {createResult?.success && (
              <div className="pr-panel-result">
                <span>
                  {t("git.prCreated", {
                    defaultValue: "PR 已创建 #{{number}}",
                    values: { number: createResult.number ?? "" },
                  })}
                </span>
                {createResult.url && (
                  <button
                    className="pr-panel-link"
                    onClick={() => openExternal(createResult.url ?? "")}
                    type="button"
                  >
                    <ExternalLink size={13} strokeWidth={1.8} />
                    {createResult.url}
                  </button>
                )}
              </div>
            )}
            <div className="pr-panel-create-actions">
              <button
                className="pr-panel-btn primary"
                disabled={creating}
                onClick={() => void handleCreate()}
                type="button"
              >
                {creating
                  ? t("git.prCreating", { defaultValue: "创建中..." })
                  : t("git.prCreateButton", { defaultValue: "创建 PR" })}
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>,
    document.body,
  );
}
