import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Loader2, X } from "lucide-react";
import type { GitReflogEntry } from "../../../../preload";
import { useI18n } from "../../../i18n";
import "./ReflogDialog.css";

type ReflogDialogProps = {
  open: boolean;
  repoPath: string;
  onClose: () => void;
  onDone: () => void;
};

/** Reflog 恢复对话框：列表 + 每行重置到该提交（mixed）。 */
export function ReflogDialog({
  open,
  repoPath,
  onClose,
  onDone,
}: ReflogDialogProps): React.JSX.Element | null {
  const { t } = useI18n();
  const [entries, setEntries] = useState<GitReflogEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmingSelector, setConfirmingSelector] = useState<string | null>(
    null,
  );
  const [busySelector, setBusySelector] = useState<string | null>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    if (!open) {
      seqRef.current += 1;
      return;
    }
    let cancelled = false;
    seqRef.current += 1;
    const seq = seqRef.current;
    setEntries([]);
    setLoading(true);
    setLoadError(null);
    setActionError(null);
    setConfirmingSelector(null);
    setBusySelector(null);
    window.snow
      .gitReflog(repoPath, 50)
      .then((list) => {
        if (cancelled || seq !== seqRef.current) return;
        setEntries(list);
      })
      .catch((cause) => {
        if (cancelled || seq !== seqRef.current) return;
        setLoadError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!cancelled && seq === seqRef.current) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, repoPath]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || busySelector) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, busySelector, onClose]);

  if (!open) return null;

  const refreshEntries = async (): Promise<void> => {
    const seq = ++seqRef.current;
    try {
      const list = await window.snow.gitReflog(repoPath, 50);
      if (seq !== seqRef.current) return;
      setEntries(list);
    } catch (cause) {
      if (seq !== seqRef.current) return;
      setActionError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const handleReset = async (entry: GitReflogEntry): Promise<void> => {
    if (busySelector) return;
    setBusySelector(entry.selector);
    setActionError(null);
    try {
      const result = await window.snow.gitReset(repoPath, entry.hash, "mixed");
      if (!result.success) {
        setActionError(
          result.message ||
            t("git.reflogResetFailed", { defaultValue: "重置失败" }),
        );
        return;
      }
      onDone();
      setConfirmingSelector(null);
      await refreshEntries();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusySelector(null);
    }
  };

  return createPortal(
    <div
      className="git-reflog-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busySelector) onClose();
      }}
    >
      <div
        className="git-reflog-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t("git.reflogTitle", {
          defaultValue: "操作历史（Reflog）",
        })}
      >
        <div className="git-reflog-header">
          <div className="git-reflog-title">
            <span>
              {t("git.reflogTitle", { defaultValue: "操作历史（Reflog）" })}
            </span>
          </div>
          <button
            type="button"
            className="git-reflog-close"
            aria-label={t("git.reflogClose", { defaultValue: "关闭" })}
            onClick={onClose}
            disabled={busySelector !== null}
          >
            <X size={16} />
          </button>
        </div>
        <div className="git-reflog-body">
          {actionError ? (
            <div className="git-reflog-error" role="alert">
              {actionError}
            </div>
          ) : null}
          {loading ? (
            <div className="git-reflog-state">
              <Loader2 size={15} className="spin" />
              <span>
                {t("git.reflogLoading", { defaultValue: "正在加载操作历史…" })}
              </span>
            </div>
          ) : loadError ? (
            <div className="git-reflog-error" role="alert">
              {loadError}
            </div>
          ) : entries.length === 0 ? (
            <div className="git-reflog-state">
              {t("git.reflogEmpty", { defaultValue: "没有操作历史记录" })}
            </div>
          ) : (
            <div className="git-reflog-list">
              {entries.map((entry) => {
                const confirming = confirmingSelector === entry.selector;
                const busy = busySelector === entry.selector;
                return (
                  <div
                    key={entry.selector}
                    className={`git-reflog-row${confirming ? " is-confirming" : ""}`}
                  >
                    <div className="git-reflog-row-main">
                      <div className="git-reflog-row-top">
                        <span className="git-reflog-selector">
                          {entry.selector}
                        </span>
                        <span className="git-reflog-action">
                          {entry.action}
                        </span>
                        <span className="git-reflog-hash" title={entry.hash}>
                          {entry.shortHash}
                        </span>
                        <span className="git-reflog-date">{entry.date}</span>
                      </div>
                      <div className="git-reflog-message" title={entry.message}>
                        {entry.message}
                      </div>
                      {confirming ? (
                        <div className="git-reflog-confirm-hint">
                          {t("git.reflogConfirmHint", {
                            defaultValue:
                              "将执行 git reset --mixed {{hash}}，工作区修改会保留。",
                            values: { hash: entry.shortHash },
                          })}
                        </div>
                      ) : null}
                    </div>
                    <div className="git-reflog-row-actions">
                      {confirming ? (
                        <>
                          <button
                            type="button"
                            className="git-reflog-btn danger"
                            onClick={() => void handleReset(entry)}
                            disabled={busySelector !== null}
                          >
                            {busy ? (
                              <Loader2 size={13} className="spin" />
                            ) : null}
                            {t("git.reflogConfirmReset", {
                              defaultValue: "确认重置",
                            })}
                          </button>
                          <button
                            type="button"
                            className="git-reflog-btn"
                            onClick={() => setConfirmingSelector(null)}
                            disabled={busySelector !== null}
                          >
                            {t("git.reflogCancel", { defaultValue: "取消" })}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="git-reflog-btn"
                          onClick={() => {
                            setConfirmingSelector(entry.selector);
                            setActionError(null);
                          }}
                          disabled={busySelector !== null}
                        >
                          {t("git.reflogResetHere", {
                            defaultValue: "重置到此 (mixed)",
                          })}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
        <div className="git-reflog-footer">
          <button
            type="button"
            className="git-reflog-btn"
            onClick={onClose}
            disabled={busySelector !== null}
          >
            {t("git.reflogFooterClose", { defaultValue: "关闭" })}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
