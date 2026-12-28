import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { GitCommitHorizontal, Loader2, X } from "lucide-react";
import type { GitLogEntry, RebaseStep } from "../../../../preload";
import { useI18n } from "../../../i18n";
import { formatDate } from "./gitGraphUtils";
import "./SquashDialog.css";

type SquashAction = "pick" | "squash" | "fixup" | "drop" | "reword";

const SQUASH_ACTIONS: SquashAction[] = [
  "pick",
  "squash",
  "fixup",
  "drop",
  "reword",
];

type SquashDialogProps = {
  open: boolean;
  repoPath: string;
  onClose: () => void;
  onDone: () => void;
};

/** 简化交互式整理：选择起点提交与每个提交的 rebase 操作。 */
export function SquashDialog({
  open,
  repoPath,
  onClose,
  onDone,
}: SquashDialogProps): React.JSX.Element | null {
  const { t } = useI18n();
  const [commits, setCommits] = useState<GitLogEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [startIndex, setStartIndex] = useState(0);
  const [actions, setActions] = useState<Record<string, SquashAction>>({});
  const [messages, setMessages] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setCommits([]);
    setLoading(true);
    setLoadError(null);
    setStartIndex(0);
    setActions({});
    setMessages({});
    setSubmitError(null);
    setBusy(false);
    window.snow
      .gitLogFiltered(repoPath, 0, 50, {})
      .then((list) => {
        if (cancelled) return;
        setCommits(list);
        setStartIndex(list.length > 1 ? 1 : 0);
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
  }, [open, repoPath]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || busy) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, busy, onClose]);

  if (!open) return null;

  const actionFor = (index: number, hash: string): SquashAction => {
    const raw = actions[hash] ?? "pick";
    // 起点是 todo 首行，git 不支持对首行 squash / fixup
    if (index === startIndex && (raw === "squash" || raw === "fixup")) {
      return "pick";
    }
    return raw;
  };

  const steps: RebaseStep[] = [];
  for (let index = startIndex; index >= 0; index -= 1) {
    const commit = commits[index];
    if (!commit) continue;
    const action = actionFor(index, commit.hash);
    const message = (messages[commit.hash] ?? "").trim();
    steps.push({
      hash: commit.hash,
      action,
      message: action === "reword" ? message : null,
    });
  }

  const startCommit = commits[startIndex] ?? null;
  const base = startCommit?.parents?.[0] ?? null;
  const rewordCount = steps.filter((step) => step.action === "reword").length;
  const missingRewordMessage = steps.some(
    (step) => step.action === "reword" && !step.message,
  );
  const tooManyRewords = rewordCount > 1;
  // reword 与 squash/fixup 共用同一个 GIT_EDITOR，混用会覆盖合并消息，禁止组合。
  const mixedReword =
    rewordCount > 0 &&
    steps.some((step) => step.action === "squash" || step.action === "fixup");
  const hasNonPick = steps.some((step) => step.action !== "pick");
  const noParent = Boolean(startCommit) && !base;
  const canSubmit =
    !busy &&
    !loading &&
    !loadError &&
    commits.length > 0 &&
    Boolean(base) &&
    hasNonPick &&
    !tooManyRewords &&
    !mixedReword &&
    !missingRewordMessage &&
    !noParent;

  const validationHint = mixedReword
    ? t("git.squashRewordMixHint", {
        defaultValue: "reword 不能与 squash / fixup 同时使用",
      })
    : tooManyRewords
      ? t("git.squashMultiRewordHint", {
          defaultValue: "一次整理仅支持一个 reword 提交",
        })
      : missingRewordMessage
        ? t("git.squashRewordMessageRequired", {
            defaultValue: "reword 需要填写新的提交信息",
          })
        : noParent
          ? t("git.squashNoParent", {
              defaultValue: "起点提交没有父提交，无法整理",
            })
          : !hasNonPick
            ? t("git.squashNoChanges", {
                defaultValue: "请至少为范围内的一条提交选择 pick 以外的操作",
              })
            : null;

  const handleSelectStart = (index: number): void => {
    const commit = commits[index];
    if (!commit) return;
    setStartIndex(index);
    setSubmitError(null);
    // 起点行不能 squash / fixup，落到起点时回退为 pick
    setActions((prev) => {
      const current = prev[commit.hash];
      if (current !== "squash" && current !== "fixup") return prev;
      return { ...prev, [commit.hash]: "pick" };
    });
  };

  const handleSubmit = async (): Promise<void> => {
    if (!canSubmit || !base) return;
    setBusy(true);
    setSubmitError(null);
    try {
      const result = await window.snow.gitRebaseSequence(repoPath, base, steps);
      if (!result.success) {
        setSubmitError(
          result.message || t("git.squashFailed", { defaultValue: "整理失败" }),
        );
        return;
      }
      onDone();
      onClose();
    } catch (cause) {
      setSubmitError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div
      className="git-squash-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        className="git-squash-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t("git.squashTitle", { defaultValue: "整理提交" })}
      >
        <div className="git-squash-header">
          <div className="git-squash-title">
            <GitCommitHorizontal size={15} />
            <span>{t("git.squashTitle", { defaultValue: "整理提交" })}</span>
          </div>
          <button
            type="button"
            className="git-squash-close"
            aria-label={t("git.squashClose", { defaultValue: "关闭" })}
            onClick={onClose}
            disabled={busy}
          >
            <X size={16} />
          </button>
        </div>
        <div className="git-squash-body">
          {loading ? (
            <div className="git-squash-state">
              <Loader2 size={15} className="spin" />
              <span>
                {t("git.squashLoading", { defaultValue: "正在加载提交…" })}
              </span>
            </div>
          ) : loadError ? (
            <div className="git-squash-error" role="alert">
              {loadError}
            </div>
          ) : commits.length === 0 ? (
            <div className="git-squash-state">
              {t("git.squashEmpty", { defaultValue: "没有可整理的提交" })}
            </div>
          ) : (
            <>
              <p className="git-squash-intro">
                {t("git.squashIntro", {
                  defaultValue:
                    "选择整理起点，起点到 HEAD 之间的提交将按所选操作从旧到新重放；仅支持一个 reword。",
                })}
              </p>
              <div className="git-squash-range">
                {t("git.squashRange", {
                  defaultValue: "整理范围：{{count}} 条提交（旧 → 新）",
                  values: { count: startIndex + 1 },
                })}
              </div>
              <div className="git-squash-list">
                {commits.map((commit, index) => {
                  const inRange = index <= startIndex;
                  const isStart = index === startIndex;
                  const action = actionFor(index, commit.hash);
                  return (
                    <div
                      key={commit.hash}
                      className={`git-squash-row${
                        inRange ? " is-in-range" : ""
                      }${isStart ? " is-start" : ""}`}
                    >
                      <label
                        className="git-squash-start"
                        title={t("git.squashStartLabel", {
                          defaultValue: "整理起点",
                        })}
                      >
                        <input
                          type="radio"
                          name="git-squash-start"
                          checked={isStart}
                          disabled={busy}
                          onChange={() => handleSelectStart(index)}
                        />
                        <span>
                          {t("git.squashStartShort", { defaultValue: "起点" })}
                        </span>
                      </label>
                      <div className="git-squash-row-main">
                        <div className="git-squash-row-title">
                          <span className="git-squash-hash">
                            {commit.shortHash}
                          </span>
                          <span
                            className="git-squash-message"
                            title={commit.message}
                          >
                            {commit.message}
                          </span>
                        </div>
                        <div className="git-squash-row-meta">
                          <span className="git-squash-author">
                            {commit.author}
                          </span>
                          <span>{formatDate(commit.date)}</span>
                          {index === 0 ? (
                            <span className="git-squash-badge">
                              {t("git.squashHead", { defaultValue: "HEAD" })}
                            </span>
                          ) : null}
                          {isStart ? (
                            <span className="git-squash-badge is-start">
                              {t("git.squashStartLabel", {
                                defaultValue: "整理起点",
                              })}
                            </span>
                          ) : null}
                        </div>
                      </div>
                      {inRange ? (
                        <select
                          className="git-squash-action"
                          value={action}
                          disabled={busy}
                          aria-label={t("git.squashActionLabel", {
                            defaultValue: "整理操作",
                          })}
                          onChange={(event) => {
                            const next = event.target.value as SquashAction;
                            setSubmitError(null);
                            setActions((prev) => ({
                              ...prev,
                              [commit.hash]: next,
                            }));
                          }}
                        >
                          {SQUASH_ACTIONS.map((item) => (
                            <option
                              key={item}
                              value={item}
                              disabled={
                                isStart &&
                                (item === "squash" || item === "fixup")
                              }
                            >
                              {item}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <span className="git-squash-out-of-range">
                          {t("git.squashOutOfRange", {
                            defaultValue: "不参与整理",
                          })}
                        </span>
                      )}
                      {inRange && action === "reword" ? (
                        <input
                          type="text"
                          className="git-squash-reword-input"
                          value={messages[commit.hash] ?? ""}
                          disabled={busy}
                          placeholder={t("git.squashRewordPlaceholder", {
                            defaultValue: "输入新的提交信息",
                          })}
                          onChange={(event) => {
                            const value = event.target.value;
                            setSubmitError(null);
                            setMessages((prev) => ({
                              ...prev,
                              [commit.hash]: value,
                            }));
                          }}
                        />
                      ) : null}
                    </div>
                  );
                })}
              </div>
              {validationHint ? (
                <div className="git-squash-hint">{validationHint}</div>
              ) : null}
              {submitError ? (
                <div className="git-squash-error" role="alert">
                  {submitError}
                </div>
              ) : null}
            </>
          )}
        </div>
        <div className="git-squash-footer">
          <button
            type="button"
            className="git-squash-btn"
            onClick={onClose}
            disabled={busy}
          >
            {t("git.squashCancel", { defaultValue: "取消" })}
          </button>
          <button
            type="button"
            className="git-squash-btn primary"
            onClick={() => void handleSubmit()}
            disabled={!canSubmit}
          >
            {busy ? <Loader2 size={14} className="spin" /> : null}
            {t("git.squashSubmit", { defaultValue: "开始整理" })}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
